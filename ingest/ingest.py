"""Chunk data/, embed the chunks and upsert them into Supabase `chunks` (PLAN.md M3).

    uv run ingest.py                      # provider from EMBEDDINGS_PROVIDER (default voyage)
    uv run ingest.py --provider cloudflare --reset
    uv run ingest.py --dry-run            # chunk and print the summary; no API or DB calls

Rows are upserted on (source_file, source_ref), so re-running updates in place
and never duplicates. Rows whose key no longer exists in data/ are deleted.
--reset empties the table first: use it after switching embedding provider,
because vectors from different models must never be mixed.

Keys are read from ../.env.local (then ../.env); real environment variables win.
"""

from __future__ import annotations

import argparse
import os
import sys
import time
from collections import Counter, defaultdict
from pathlib import Path

from dotenv import dotenv_values

from chunkers import Chunk, build_chunks, estimate_tokens
from embedders import BillingError, EmbedError, make_embedder

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
UPSERT_BATCH = 50
PROVIDERS = ("voyage", "cloudflare")


def load_env() -> dict[str, str | None]:
    env: dict[str, str | None] = {}
    for name in (".env", ".env.local"):  # later files win
        path = ROOT / name
        if path.is_file():
            env.update({k: v for k, v in dotenv_values(path).items() if v})
    env.update({k: v for k, v in os.environ.items() if v})
    return env


def parse_args(argv: list[str] | None, env: dict[str, str | None]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Embed data/ into Supabase chunks.")
    parser.add_argument("--provider", choices=PROVIDERS,
                        default=(env.get("EMBEDDINGS_PROVIDER") or "voyage"),
                        help="embedding provider (default: EMBEDDINGS_PROVIDER, else voyage)")
    parser.add_argument("--reset", action="store_true",
                        help="delete every row in chunks first (needed after switching provider)")
    parser.add_argument("--dry-run", action="store_true",
                        help="chunk and print the summary only; no embedding or database calls")
    parser.add_argument("--data-dir", type=Path, default=DATA_DIR)
    args = parser.parse_args(argv)
    if args.provider not in PROVIDERS:
        parser.error(f"EMBEDDINGS_PROVIDER={args.provider!r}; expected one of {PROVIDERS}")
    return args


def vector_literal(vec: list[float]) -> str:
    """pgvector text form: '[0.1,0.2,...]'."""
    return "[" + ",".join(repr(float(x)) for x in vec) + "]"


def print_chunk_summary(chunks: list[Chunk]) -> None:
    per_file: dict[str, Counter[str]] = defaultdict(Counter)
    tokens: Counter[str] = Counter()
    for c in chunks:
        per_file[c.source_file][c.lang] += 1
        tokens[c.source_file] += estimate_tokens(c.content)
    print(f"\n{'file':<18}{'chunks':>7}{'en':>5}{'ar':>5}{'~tokens':>9}")
    for name in sorted(per_file):
        n = per_file[name]
        print(f"{name:<18}{sum(n.values()):>7}{n['en']:>5}{n['ar']:>5}{tokens[name]:>9}")
    print(f"{'total':<18}{len(chunks):>7}{'':>10}{sum(tokens.values()):>9}")


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")  # Windows consoles default to cp1252
    env = load_env()
    args = parse_args(argv, env)
    started = time.perf_counter()

    chunks = build_chunks(args.data_dir)
    print(f"Chunked {len(chunks)} passages from {args.data_dir}")

    if args.dry_run:
        print_chunk_summary(chunks)
        print(f"\nDry run: nothing embedded or written. {time.perf_counter() - started:.1f}s")
        return 0

    url, key = env.get("SUPABASE_URL"), env.get("SUPABASE_SERVICE_ROLE_KEY")
    if not url or not key:
        print("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set (in .env.local).", file=sys.stderr)
        return 2

    try:
        embedder = make_embedder(args.provider, env)
    except EmbedError as exc:
        print(f"Embedder setup failed: {exc}", file=sys.stderr)
        return 2

    from supabase import create_client  # imported late so --dry-run needs no keys

    db = create_client(url, key)

    if args.reset:
        db.table("chunks").delete().gt("id", 0).execute()
        print("Reset: deleted every row in chunks.")

    print(f"Embedding with {embedder.name} ({embedder.model}) ...")
    t0 = time.perf_counter()
    try:
        result = embedder.embed_documents([c.content for c in chunks])
    except BillingError as exc:
        print(f"\nSTOP: {exc}", file=sys.stderr)
        return 3
    except EmbedError as exc:
        print(f"\nEmbedding failed: {exc}", file=sys.stderr)
        return 1
    embed_s = time.perf_counter() - t0

    t0 = time.perf_counter()
    rows = [
        {"source_file": c.source_file, "source_ref": c.source_ref, "lang": c.lang,
         "content": c.content, "embedding": vector_literal(v)}
        for c, v in zip(chunks, result.vectors, strict=True)
    ]
    try:
        for i in range(0, len(rows), UPSERT_BATCH):
            db.table("chunks").upsert(rows[i:i + UPSERT_BATCH], on_conflict="source_file,source_ref").execute()
    except Exception as exc:  # postgrest raises APIError; show the hint that matters most
        msg = str(exc)
        print(f"\nUpsert failed: {msg}", file=sys.stderr)
        if "ON CONFLICT" in msg or "42P10" in msg:
            print("Apply supabase/migrations/0003_chunks_unique_ref.sql first.", file=sys.stderr)
        return 1

    # Remove rows whose source no longer exists (e.g. a renamed PDF heading).
    keep = {c.key for c in chunks}
    existing = db.table("chunks").select("id,source_file,source_ref").range(0, 9999).execute().data
    stale = [r["id"] for r in existing if (r["source_file"], r["source_ref"]) not in keep]
    if stale:
        db.table("chunks").delete().in_("id", stale).execute()
    upsert_s = time.perf_counter() - t0

    total_rows = db.table("chunks").select("id", count="exact").limit(1).execute().count

    print_chunk_summary(chunks)
    approx = " (estimated)" if result.tokens_estimated else ""
    print(f"\nprovider       {embedder.name} / {embedder.model}")
    print(f"tokens         {result.tokens}{approx}")
    print(f"embed          {embed_s:.1f}s")
    print(f"upsert         {upsert_s:.1f}s ({len(rows)} rows, {len(stale)} stale removed)")
    print(f"rows in chunks {total_rows}")
    print(f"total time     {time.perf_counter() - started:.1f}s")
    if total_rows != len(chunks):
        print(f"WARNING: expected {len(chunks)} rows in chunks, found {total_rows}.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
