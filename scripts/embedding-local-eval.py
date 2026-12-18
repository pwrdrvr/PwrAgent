#!/usr/bin/env python3
"""Compare two already downloaded GGUFs with one local llama-server binary."""
import argparse
import http.client
import json
import math
import os
import re
from pathlib import Path
import secrets
import socket
import statistics
import subprocess
import tempfile
import time

DOCS = [
    ("vault", "Nadia Voss rotated the release bot key. The vault record keeps a key fingerprint and the update invalidates old probes."),
    ("ios", "Harold swapped the iOS signing team to PwrDrvr. Automatic signing still uses the release bundle ID."),
    ("worktree", "The Git worktree named frost-marsh was removed after its snapshots were verified. The thread remains readable from its archived snapshot."),
    ("restore", "A restart restored drafts on the same desktop. Unsent replies are viewer-local and never move through federation."),
    ("retrieval", "The team uses hybrid search: exact identifiers come from full text and semantic matches from embeddings. Model switches require a new vector index."),
    ("metal", "Gemma initialized 25 layers on Apple Metal. Studio briefly showed Loaded while the listener still returned HTTP 503."),
    ("batch", "createEmbeddingService shares two admission slots between the owner and MCP. A burst receives a busy error without enqueuing more work."),
    ("leases", "resource_checkout_acquire grants a counted CPU lease. The request is released by its allocation ID and generation."),
    ("sqlite", "APP_DB_WRITE_LIMIT tracks SQLite commits during the operation. Open and seed the database before starting measurement."),
    ("network", "Cloudflare authenticated the remote owner with a rotated public key. Network reconnect uses a fresh access token."),
    ("journal", "The composer journals short drafts and prunes stale entries after finalization. The last unsent draft can be restored in the same window."),
    ("model", "Qwen uses last-token pooling. A purpose-specific instruction belongs on the query; documents are embedded as written."),
    ("schema", "readSettingsProjection reached the Node Vitest bytecode cap. The embedding projection was extracted into a helper while keeping the output fields."),
    ("schedule", "Automation rules use IANA time zones. A weekday schedule fires once on Mondays even when a daylight saving time boundary shifts a job."),
    ("dock", "Switching a desktop theme preserves window appearance tokens. The product icon is packaged with actool; it is not drawn from CSS."),
    ("longarch", ("The factory prepares work for several repositories. Owners validate permission, load run configuration, and track the saved output. "
                  "Retries reuse the existing state and keep all successful intermediate results. " * 5)
                 + "ArchivePickReconcile restores the final retained Git worktree snapshot before asking the operator to dispose of unused output."),
    ("storage", ("Nightly cleanup revisits completed tasks. Each job reads metadata, checks the run status, and uses the owner store to update its progress. "
                 "The service records checkpoints for later verification. " * 5)
                + "CardVisibilityJoin filters archived records out of the Attention tray while preserving the developer's pinned projects."),
]
QUERIES = [
    ("short", "Who rotated the release automation credential?", "vault"),
    ("short", "Why did the UI look ready before the local model could accept requests?", "metal"),
    ("short", "What happens to an unsent reply on a different viewer?", "restore"),
    ("names", "Nadia Voss", "vault"),
    ("names", "frost-marsh", "worktree"),
    ("names", "PwrDrvr iOS provisioning", "ios"),
    ("code", "resource_checkout_acquire lease generation", "leases"),
    ("code", "APP_DB_WRITE_LIMIT and setup outside the measurement", "sqlite"),
    ("code", "readSettingsProjection over the function limit", "schema"),
    ("code", "createEmbeddingService concurrent owner and MCP admission", "batch"),
    ("long", "ArchivePickReconcile recovery from saved worktree", "longarch"),
    ("long", "CardVisibilityJoin and archived Attention rows", "storage"),
]
QWEN_PREFIX = "Instruct: Given a query about a software project, retrieve relevant code or project notes.\nQuery:"
BGE_PREFIX = "Represent this sentence for searching relevant passages: "


def post(port, key, inputs, dimensions, timeout=60):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request("POST", "/v1/embeddings",
                     json.dumps({"model": "local-test", "input": inputs}),
                     {"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
        response = conn.getresponse()
        if response.status != 200:
            raise RuntimeError(f"embedding HTTP {response.status}: {response.read(300)!r}")
        data = sorted(json.load(response)["data"], key=lambda row: row["index"])
        vectors = [row["embedding"] for row in data]
        assert len(vectors) == len(inputs)
        assert all(len(v) == dimensions and all(math.isfinite(n) for n in v) for v in vectors)
        return vectors
    finally:
        conn.close()


def rss_mib(pid):
    return int(subprocess.check_output(["/bin/ps", "-o", "rss=", "-p", str(pid)])) / 1024


def boot(binary, path, pooling, dimensions, context, log, threads):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    key = secrets.token_hex(32)
    cmd = [binary, "-m", path, "--embedding", "--pooling", pooling, "--host", "127.0.0.1",
           "--port", str(port), "--alias", "local-test", "--no-webui", "--no-slots", "-ngl", "99",
           "--fit", "off", "-c", str(context), "-b", "2048", "-ub", "2048", "-np", "1",
           "-t", str(threads), "-tb", str(threads)]
    started = time.monotonic()
    proc = subprocess.Popen(cmd, env={"PATH": os.defpath, "LLAMA_API_KEY": key}, stdout=log, stderr=log)
    try:
        while time.monotonic() - started < 60 and proc.poll() is None:
            try:
                post(port, key, ["PwrAgent local readiness check"], dimensions, timeout=2)
                return proc, port, key, time.monotonic() - started
            except (ConnectionError, TimeoutError, http.client.HTTPException, RuntimeError):
                time.sleep(0.05)
        log.seek(0)
        raise RuntimeError(f"startup did not complete: {log.read().decode(errors='replace')[-1800:]}")
    except BaseException:
        stop(proc)
        raise


def stop(proc):
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def similarity(left, right):
    return sum(a * b for a, b in zip(left, right)) / math.sqrt(sum(a*a for a in left) * sum(b*b for b in right))


def run(binary, name, path, pooling, dimensions, prefix, context, runs, threads):
    starts, idle, peaks, throughputs, rank_rows = [], [], [], [], []
    for attempt in range(runs):
        with tempfile.TemporaryFile() as log:
            proc, port, key, started = boot(binary, path, pooling, dimensions, context, log, threads)
            try:
                starts.append(started)
                idle.append(rss_mib(proc.pid))
                if attempt:
                    continue
                doc_vectors = [post(port, key, [doc], dimensions)[0] for _, doc in DOCS]
                for category, query, expected in QUERIES:
                    query_vector = post(port, key, [prefix + query], dimensions)[0]
                    ranked = sorted(range(len(DOCS)), key=lambda i: similarity(query_vector, doc_vectors[i]), reverse=True)
                    rank = next(n for n, i in enumerate(ranked, 1) if DOCS[i][0] == expected)
                    rank_rows.append({"group": category, "expected": expected, "rank": rank})
                for _ in range(5):
                    start = time.monotonic()
                    for offset in range(0, 12, 4):
                        post(port, key, [doc for _, doc in DOCS[offset:offset+4]], dimensions)
                    throughputs.append(12 / (time.monotonic() - start))
                    peaks.append(rss_mib(proc.pid))
                log.seek(0)
            finally:
                stop(proc)
            log.seek(0)
            diagnostics = log.read().decode(errors="replace").splitlines()
            metal = [line.strip() for line in diagnostics
                     if re.search(r"offloaded [1-9][0-9]*/[1-9][0-9]* layers|Apple M[1-9]", line, re.IGNORECASE)]
    return {"model": name, "weightBytes": Path(path).stat().st_size, "dimensions": dimensions, "metalDiagnostics": metal,
            "readySeconds": [round(x, 3) for x in starts], "idleRssMiB": [round(x, 1) for x in idle],
            "maxSampledWarmRssMiB": round(max(peaks), 1), "medianWarmDocumentsPerSecond": round(statistics.median(throughputs), 2),
            "hitAt1": sum(x["rank"] == 1 for x in rank_rows), "hitAt3": sum(x["rank"] <= 3 for x in rank_rows),
            "mrr": round(statistics.mean(1 / x["rank"] for x in rank_rows), 3), "ranks": rank_rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--llama-server", type=Path, required=True)
    parser.add_argument("--bge", type=Path)
    parser.add_argument("--qwen", type=Path)
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--threads", type=int, default=2)
    args = parser.parse_args()
    if not (args.bge or args.qwen) or args.runs < 1 or args.threads < 1:
        parser.error("provide at least one GGUF and positive runs and threads")
    binary = str(args.llama_server.resolve(strict=True))
    models = [
        ("BGE Small v1.5", args.bge, "cls", 384, BGE_PREFIX, 512),
        ("Qwen3-Embedding-0.6B", args.qwen, "last", 1024, QWEN_PREFIX, 512),
    ]
    results = [run(binary, name, str(path.resolve(strict=True)), pooling, dims, prefix, context, args.runs, args.threads)
               for name, path, pooling, dims, prefix, context in models if path]
    print(json.dumps({"documents": len(DOCS), "queries": len(QUERIES), "threads": args.threads, "results": results}, indent=2))


if __name__ == "__main__":
    main()
