# Managed embedding runtime verification

The [manifest](../apps/desktop/src/main/embeddings/managed-embedding-manifest.ts)
pins the BGE Small English v1.5 F16 GGUF and a separate llama.cpp archive per
target. The existing Apple Silicon revision and profile directory stay valid.
Each archive has a distinct revision, including in the embedding space ID.

| Target | Runtime | Execution | Native evidence |
| --- | --- | --- | --- |
| macOS arm64 | b13435 macos-arm64 | CPU, BLAS and Metal, 99 layers requested | [Passed on macos-26](https://github.com/pwrdrvr/PwrAgent/actions/runs/51885766873/job/160415473822) |
| Linux x64 | b13435 ubuntu-x64 | CPU dispatch, zero GPU layers | [Passed on ubuntu-latest](https://github.com/pwrdrvr/PwrAgent/actions/runs/51885766873/job/160415473872) |
| Windows x64 desktop | b13435 win-cpu-x64 | CPU dispatch, zero GPU layers | [Passed on windows-latest](https://github.com/pwrdrvr/PwrAgent/actions/runs/51885766873/job/160415473662) |
| Intel Mac | b13000 macos-x64 | CPU and BLAS, no Metal library | Staged only, disabled. No native Intel smoke. |

The three native jobs ran against `a9cb1d3f01` on 2026-12-26 UTC. All three
verified installation, anonymous rejection, authenticated 384-dimensional
readiness, offline restoration and listener shutdown. Linux and macOS ran
the built Outpost CLI. Windows ran the installer and owner directly. The
same CLI smoke passed on an Apple M5 Max, where `llama-server --list-devices`
reported Metal (MTL0) and Accelerate.

The Linux server requires glibc 2.34 or later, libstdc++ with
GLIBCXX_3.4.30, OpenSSL 3 and libgomp. The glibc gate excludes musl.
Windows requires System32 tar.exe and the Visual C++ runtime (MSVCP140 and
VCRUNTIME140). Both x64 packages include a baseline x64 CPU backend alongside
optimized backends. No CUDA, Vulkan or GPU driver download is involved.
Missing dependencies fail the child probe. A Metal request alone does not
establish that a particular Mac offloaded layers.

[Upstream removed Intel builds](https://github.com/ggml-org/llama.cpp/pull/34402)
before b13435. The [b13000 archive](https://github.com/ggml-org/llama.cpp/releases/tag/b13000)
contains an x86_64 Mach-O server. Its download and extracted inventory were
verified separately. Keep it out of runtime selection until a maintained build
and a native Intel probe are available. Other unsupported targets retain manual
endpoints. Outpost retains its existing Linux and macOS host restriction.

## Artifact review

- The [pinned GGUF model card](https://huggingface.co/unsloth/bge-small-en-v1.5-GGUF/blob/395309658a295cc893b3aa279136ce84f472fc62/README.md)
  declares MIT. The 67,582,560 byte file matched the SHA-256 in the manifest.
- [llama.cpp](https://github.com/ggml-org/llama.cpp/blob/b13435/LICENSE) is MIT.
  Both Mac archives and Linux contain LICENSE. The Windows ZIP includes
  libomp.dll and LICENSE-LLVM-OpenMP ([Apache 2.0 with LLVM exceptions](https://llvm.org/LICENSE.txt)).
  Preserve the full archive notices. Binaries and weights are fetched from
  upstream on explicit request and are absent from the shipped package.
- Each archive size and SHA-256 matched the GitHub release asset metadata
  ([b13435](https://github.com/ggml-org/llama.cpp/releases/tag/b13435) and b13000).
  For a new pin, independently extract the verified archive. Sort basenames
  with JavaScript's default sort. Hash the UTF-8 JSON array of triples
  `[name, "file", hexSha256]` or `[name, "link", target]` without whitespace.
  Count regular file bytes only. Preserve the flat Windows layout in its own
  directory. Reject extra files, changed link targets and changed file bytes.

## Reproduce the smoke

On a native runner with workspace dependencies installed, run

```sh
pnpm --filter @pwragent/desktop exec tsx scripts/smoke-managed-embeddings.ts --confirm-download
```

To include the actual CLI on Linux or macOS, build the Outpost package and
append `--outpost` to the smoke command. The smoke checks that a manual
profile configuration is byte-identical after provisioning.

The [workflow](../.github/workflows/managed-embeddings.yml) uses disposable
profiles. It exercises the one-shot provisioning path, waits for child close,
then restores the verified installation with download and settings writes
forbidden. Each child must bind its own loopback port, reject anonymous
requests and return a finite, nonzero 384-dimensional vector with its own
key. The smoke checks for connection refusal after disposal.

The Outpost command `pwragent embeddings-install --confirm-download` installs
for the selected profile without changing provider or MCP access. Only a
saved local selection with `managed_local = true` restores a child on owner
startup. Missing files, a failed probe or a stopped child leave that provider
unavailable. No code path retries a managed request against a hosted provider.
