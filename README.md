# EngiLens — Engineering Knowledge Copilot

A RAG system that indexes a codebase (manual upload or a live GitHub repo) and answers engineering questions with citations down to the exact file and line. It combines hybrid retrieval, a BM25 reranker, a code dependency graph, JWT auth with RBAC, multi-provider LLM support, an evaluation harness, an automated test suite, and Docker deployment files.

Everything marked "verified" below was run against the real stack (PostgreSQL 16 + pgvector, Redis 7, BullMQ), not mocked.

## Results at a glance

| Area | Result | How it was measured |
|---|---|---|
| Retrieval quality | MRR **0.466 → 0.553** (+19%), Recall@5 **0.727 → 0.773** vs. a vector-only baseline | 22-question benchmark over this repo's own source (see [Benchmarks](#benchmarks)) |
| Citation faithfulness | **99.1%** of cited chunks supported by the answer | Token-overlap check in the eval harness |
| Ingestion throughput | **29 files in 0.96 s (~30 files/s)**, 0 failures | `ingest-bench.mjs`, in-process worker, concurrency 4 |
| Latency (retrieval + rerank) | p95 **17.1 ms (miss) → 9.5 ms (cache hit)**, −44% | `bench.mjs`, 40 requests each, Mock LLM |
| Tests | **22** automated tests (unit + integration on live Postgres/Redis) | `npm test` |
| Security | Privilege escalation + IDOR found and fixed, with regression tests; login throttled after 10 attempts / 15 min | `test/security.test.ts` + live curl check |

All numbers are from a local machine with small inputs. They show relative improvements and that the pipeline works end to end, not production capacity.

## Architecture

```
                    React frontend (Vite)
                            │
                            ▼
                  Express API (Node/TS)
                            │
        ┌───────────────────┼───────────────────┐
        ▼                   ▼                   ▼
  PostgreSQL 16         Redis 7              BullMQ
  + pgvector      (cache, rate limit,     ingestion queue
  (HNSW index +     repo-job progress)         │
  full-text search)                            ▼
        ▲                                 ingestion worker
        │                            (chunk → embed → store,
        └────────────────────────────  + dependency edges)
```

- **Retrieval:** pgvector cosine similarity (HNSW index) + Postgres full-text search (`tsvector`/`ts_rank`), fused, then reranked by an Okapi BM25 second-stage pass (`src/reranker.ts`).
- **Ingestion:** async via a BullMQ queue backed by Redis. `POST /documents` returns `202 PENDING` immediately; a worker (standalone process or the API's in-process one) consumes the queue.
- **Dependency graph:** regex-based import/require extraction for JS/TS/Python, with self-healing resolution (a file can be ingested before the file it imports; resolution retries at write time and read time).
- **Citations:** every answer returns exact `{filePath, startLine, endLine}` plus a token-overlap faithfulness check that flags citations the answer doesn't support.
- **LLM providers:** Anthropic, OpenAI-compatible (Groq/Together/OpenRouter/Ollama/Azure via `OPENAI_BASE_URL`), Gemini, and an offline extractive Mock. Selectable per request, with a visible fallback to Mock if the requested provider has no key.

## Quick start

### Docker for the data services (recommended)

```bash
docker compose up -d postgres redis
```

### Run the backend

```bash
cd backend
npm install
export DATABASE_URL="postgresql://eng_copilot:dev_password_change_me@localhost:5432/eng_copilot"
export REDIS_URL="redis://localhost:6379"
export JWT_SECRET="$(openssl rand -base64 32)"
npm run dev
```

The schema is created automatically on boot. API: `http://localhost:4000`.

### Run the frontend

```bash
cd frontend
npm install
npm run dev
```

Frontend: `http://localhost:5173`.

### Full stack in Docker

```bash
cp .env.example .env
docker compose up --build
```

Frontend on `http://localhost:8080`. Scale ingestion with `docker compose up --scale worker=3`.

> **Verification status:** the `postgres` and `redis` services in `docker-compose.yml` are verified. The backend, worker and frontend images have not been built or run from the compose file in the development environment. The backend's production build (`npm run build && node dist/server.js`) was run against live Postgres and Redis.

### Demo data

```bash
cd backend
npm run seed-demo
```

This creates a demo user, org and project with 3 sample documents and prints a `projectId` and a token so you can try the chat endpoint right away.

## Benchmarks

All benchmark scripts run from `backend/` and need the API server running with `JWT_SECRET`, `DATABASE_URL` and `REDIS_URL` set (see above).

### 1. Retrieval quality (ablation)

**Setup:** the repo's own `backend/src` (29 TypeScript files) is ingested into a fresh project, then 22 hand-written questions (`backend/evaluation/questions.json`) are run in three retrieval modes. Each question has one expected source file. Metrics are computed at the file level with K=5.

```bash
cd backend
node benchmarks/ingest-bench.mjs        # prints projectId and ingestion time
ID=<projectId printed above>
RETRIEVAL_MODE=vector    npm run evaluate -- $ID
RETRIEVAL_MODE=norerank  npm run evaluate -- $ID
RETRIEVAL_MODE=full      npm run evaluate -- $ID
```

| Mode | Precision@5 | Recall@5 | MRR | Citation coverage |
|---|---|---|---|---|
| `vector` — vector similarity only | 0.220 | 0.727 | 0.466 | 1.000 |
| `norerank` — hybrid fusion, no rerank | 0.220 | 0.727 | 0.443 | 1.000 |
| `full` — hybrid + BM25 rerank (default) | **0.242** | **0.773** | **0.553** | 0.991 |

**Reading the results:** the BM25 rerank stage is what improves ranking (+19% MRR over vector-only, +25% over hybrid without rerank). Fusing keyword search with vector search *without* reranking did not beat vector-only on this benchmark. Precision@5 is low in every mode by construction: each question has a single correct file but up to 5 files are returned.

### 2. Ingestion throughput

```bash
node benchmarks/ingest-bench.mjs
```

Result: **29 files, 0 failed, 0.96 s, ~30 files/s** (upload via API → BullMQ → chunk → embed → store, worker concurrency 4).

### 3. Chat latency and the Redis answer cache

```bash
node benchmarks/bench.mjs <projectId> <token>
```

40 cache-miss requests (unique question each) and 40 cache-hit requests, sequential, Mock LLM (so this measures retrieval + rerank + API overhead, not LLM network time):

| | p50 | p95 | mean |
|---|---|---|---|
| Cache miss | 10.8 ms | 17.1 ms | 11.9 ms |
| Cache hit | 8.0 ms | 9.5 ms | 8.2 ms |

The cache matters far more when a miss triggers a real LLM call (seconds); that case is not measured here. Chat is limited to 100 requests/hour per user, so the script stays under that.

### Benchmark limitations

- The question set is small (22) and was written by the author against a corpus of 29 files; treat differences as directional, not statistically significant.
- Embeddings are an offline hashing implementation (`src/embeddings.ts`), not a semantic model, so the vector-only baseline is weaker than it would be with real embeddings. Swapping in a real embedding model is a one-interface change.
- Numbers are from a single local machine with small files.

## LLM providers

| Provider | Env var | Notes |
|---|---|---|
| Anthropic (Claude) | `ANTHROPIC_API_KEY` | Verified live |
| OpenAI-compatible | `OPENAI_API_KEY` (+ optional `OPENAI_BASE_URL`, `OPENAI_MODEL`) | Covers OpenAI, Groq, Together, Fireworks, OpenRouter, Mistral, local Ollama, Azure OpenAI. Implemented against the standard `/chat/completions` shape; not network-tested |
| Google Gemini | `GEMINI_API_KEY` | Verified live; testing it caught and fixed a crash caused by a deprecated default model name |
| Mock (offline, extractive) | none, always on | Composes answers from the top retrieved chunks verbatim: no hallucination risk, no fluent prose |

`GET /api/v1/projects/:id/chat/providers` reports which are configured (no keys leaked). `POST .../chat` accepts an optional `provider`/`model` per request; an unconfigured provider falls back to Mock visibly (the response's `provider`/`model` fields show what actually ran).

## Security

Found and fixed during development, each with a regression test:

1. **Privilege escalation:** an org ADMIN could grant themselves (or anyone) the OWNER role via `POST /organizations/:id/members`. Fixed: only an existing OWNER can assign OWNER.
2. **IDOR:** `GET /chat/:conversationId` checked that the caller was a VIEWER of *some* project but never that the conversation belonged to the project in the URL. Fixed: scoped to the URL's project.
3. **No brute-force protection:** `/auth/login` had no rate limiting. Fixed: 10 attempts / 15 min per IP, backed by Redis `INCR` + `EXPIRE`. Verified with a live request loop: ten `401` responses, then `429`.

Known gaps: CORS is wide open (fine for development, restrict before deployment); there is no JWT revocation (a stolen token is valid for the full 7-day expiry); a startup warning is printed if `JWT_SECRET` is unset because the fallback value is public in this source.

## What's real vs. not built

| Component | Status |
|---|---|
| PostgreSQL + pgvector | Real: HNSW index, verified with live queries |
| Redis (cache, rate limit, job progress) | Real |
| BullMQ ingestion queue + worker | Real, plus a standalone `worker.ts` entrypoint for independent scaling |
| Postgres full-text search | Real: `tsvector`/`ts_rank` |
| BM25 reranker | Real Okapi BM25, **not** a neural cross-encoder. `rerank()` in `src/reranker.ts` is the one function to replace |
| Embeddings | Offline hashing implementation; swap `EmbeddingProvider` for a real model |
| Code dependency graph | Real regex-based extraction (JS/TS/Python) |
| Automated tests | 22 tests, unit + integration against live Postgres and Redis |
| Docker deployment | Data services verified; app images written but not built in the dev environment |
| GitHub ingestion | Real GitHub API calls; subject to GitHub's rate limits (60/hr unauthenticated) |

## Module map

```
backend/src/
  db.ts              PostgreSQL connection + schema (vector column, HNSW index, tsvector/GIN index)
  auth.ts            bcrypt + JWT
  rbac.ts            authenticate + authorize(minRole) middleware
  asyncHandler.ts    prevents Express 4 async errors from crashing the process
  chunking.ts        code-aware (function/class boundary) + prose (windowed) chunkers
  embeddings.ts      EmbeddingProvider interface + offline hashing implementation
  ingestion.ts       parse -> chunk -> embed -> store -> extract dependency edges
  queue.ts           BullMQ queue + worker wiring, graceful shutdown
  worker.ts          standalone worker entrypoint (docker-compose `worker` service)
  github.ts          GitHub API client (tree listing + raw file fetch)
  retrieval.ts       hybrid search: pgvector + full-text, fused, reranked (RETRIEVAL_MODE switch for ablations)
  reranker.ts        Okapi BM25 second-stage reranking
  dependencyGraph.ts import/require extraction + neighbor/full-graph queries
  citations.ts       token-overlap faithfulness check
  llm.ts             LLMProvider interface: Anthropic/OpenAI-compatible/Gemini/Mock
  cache.ts           Redis-backed answer cache (10 min TTL)
  rateLimit.ts       Redis-backed rate limiter (chat + auth)
  repoJobs.ts        Redis-backed repo-ingestion job progress
  routes/            auth, orgs+projects, documents, chat, repositories, dependencies
backend/test/        chunking, reranker, dependencyGraph (unit); security, pipeline (integration)
backend/evaluation/  questions.json, run.ts (Precision@K, Recall@K, MRR, citation coverage)
backend/benchmarks/  ingest-bench.mjs, bench.mjs
frontend/src/        React app: auth, sidebar, chat, documents, repositories, dependency graph
```

## Tests

```bash
cd backend
npm test
```

Unit tests run without services. The integration tests (`pipeline`, `security`) require Postgres and Redis to be running with `DATABASE_URL` and `REDIS_URL` set.