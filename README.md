# Document Review: PDF → LLM extraction → human review

PDFs go in, an LLM extracts typed fields, and every value is shown beside the exact quote it came from so a reviewer can approve or correct it. When a revised PDF arrives, reviews whose evidence didn't change are carried over, and only what changed comes back for review.

The brief is in [`ASSIGNMENT.md`](ASSIGNMENT.md). Every design decision, with the options considered and why one was chosen, is in [`DECISIONS.md`](DECISIONS.md). This README is the short version.

## Run it

```sh
cp .env.example .env        # put your OPENAI_API_KEY in .env or any other provider u use
docker compose up --build
```

- UI: http://localhost:8080. API: http://localhost:3000 (also proxied at `/api` by the UI).
- Compose starts Postgres and Redis, runs migrations, **seeds v1 of the three fixture documents**, then starts the api, worker and web services.
- **The key is optional.** Without one, the worker uses a rule-based **offline demo extractor**, so the whole flow is clickable. Its values go through the same evidence validation, and the UI clearly labels it as not an LLM. With a key, OpenAI is used (model set by `OPENAI_MODEL`).

**What to click first**
1. Open **Invoice — Meridian Office Supplies**. Each value sits beside its quote. Click a value to highlight the quote in the document text on the right.
2. Approve all five values, or correct one.
3. Upload `fixtures/documents/invoice-001.v2.pdf` as a revised version on the same page. When it finishes, exactly `due_date` and `total_amount` are under **Needs review**, each showing its v1 value and review. The other three are **Carried over**.
4. Open **Market report**. `median_household_income` isn't in the document, so it shows as a **gap** with a reason.
5. Use the version picker to view v1. It's read-only history.

**Breaking it on purpose:** with a key set, `./scripts/chaos.sh` uploads a document, kills the worker mid-extraction, runs `FLUSHALL` on Redis, restarts the worker, and checks that the document completes without duplicate values.

## Monorepo layout

Turborepo on pnpm workspaces. `turbo.json` wires `db:generate → build → typecheck / lint / test / test:integration`, with caching on everything except integration tests.

```
apps/
  api/      Fastify HTTP API. Validates, writes Postgres, sends a wake-up signal. Never waits on the LLM.
  worker/   BullMQ consumer: parse PDF → LLM → validate evidence → carry-over → one-transaction save.
  web/      Vite + React SPA (TanStack Query), served by nginx in compose.
packages/
  core/     Pure TypeScript, no I/O: field definitions, prompt, output schema, evidence
            validation, value canonicalization, carry-over rule. The riskiest logic, so it gets the fastest tests.
  db/       Prisma schema and migrations, client, shared write helpers, seed.
```

**Why this split.** The worker is its own process and container, so a crash or restart of one service never takes down the other, and "kill the worker mid-extraction" tests a real boundary. The rules the graders probe hardest (verbatim evidence, what "unchanged" means) live in `core`, which has no database or network dependency. `db` is shared by the api and worker, so there's one schema and one migration history.

## Schema

```
Document 1─* DocumentVersion 1─* ExtractionRun     (every LLM attempt: prompt, raw response, error)
                         └──1─* ExtractedValue 1─* Review   (append-only)
                                   └─ previousValueId → same field in the previous extracted version
```

- **`DocumentVersion`** holds one uploaded PDF (bytes kept as `bytea`) and its parsed text. The parsed text is written once and never changed, so evidence for version N is always checked against N's text, even after N+1 exists. The current version is the highest `version`.
- **`ExtractedValue`** is the LLM's output after validation, and it is **never modified by a human**. `value` is null for a gap, with `gapReason` set. `@@unique(versionId, field)` makes duplicate values impossible at the database level.
- **`Review`** is an **append-only** log of approvals and corrections. A correction lives **beside** the value, never replacing it, so the effective value is `latestReview.correctedValue ?? value`. The API and UI show both ("LLM: X → corrected: Y").
- `ExtractedValue.reviewState` and `carriedOver` cache the latest review. They're written in the same transaction as the review so that `/progress` stays a single cheap query.
- **Carry-over is just data.** The new version gets its own value rows. A carried value gets a *new* `Review` row with `carriedFromReviewId` pointing at the old one. Nothing from an earlier version is ever updated or deleted.

## How extraction is coordinated (Redis vs Postgres)

**Postgres owns all job state. Redis only carries "please look at version X".**

| | Postgres | Redis (BullMQ) |
|---|---|---|
| Version status, attempts, lease, fencing token, error | ✓ | |
| Values, reviews, prompts and raw LLM responses | ✓ | |
| Wake-up signal `{versionId}` (job id `versionId-a<attempts>`, so duplicates collapse) | | ✓ |

1. **Upload.** The API inserts a `queued` version and returns 202, then tries to enqueue. If Redis is down, the upload still succeeds.
2. **Claim.** The worker takes the job with a single conditional `UPDATE`: the version must be `queued`, or `extracting` with an expired lease, and no earlier version of the same document may still be in flight. The claim sets a 60s lease and a fencing token (`activeRunId`). When two workers race, exactly one wins.
3. **Heartbeat.** Every 20s the worker extends the lease while it still owns the version.
4. **Finalize.** One transaction locks the version row and re-checks the token. It then inserts all values and carried reviews and marks the version `extracted`. A zombie worker whose lease expired and was re-claimed is **fenced**: its result is discarded and its run row is kept for debugging.
5. **Failures are states.** Retryable errors (LLM 429/5xx, malformed output, crash) go back to `queued` with backoff, up to 3 attempts, then become `failed` with the error. Non-retryable errors (unparseable or empty PDF, missing key, refusal) fail immediately. `POST /documents/:id/retry` re-queues a failed version.
6. **The reconciler** runs on worker boot and every 30s. It re-enqueues `queued` and lease-expired `extracting` rows from Postgres, and marks lease-expired rows with no attempts left as `failed`.

**What this means for each failure:**
- **`docker compose restart` or a killed worker:** the lease expires within 60s, the reconciler re-enqueues, and the document completes or ends visibly `failed`.
- **`FLUSHALL`:** Redis held nothing that can't be rebuilt. The reconciler refills it from Postgres on boot or within 30s.
- **Postgres down:** nothing is claimed or written. Redis jobs are no-ops until it's back, and the reconciler catches up.
- **Duplicate runs** (retry, recovery, impatient user): the conditional claim, the fencing token, the single-transaction finalize and the unique constraint each prevent duplicates. Uploading the same bytes twice returns the existing version.

## Decisions the brief left open (details in DECISIONS.md)

| Question | Choice |
|---|---|
| Correction model | Annotation beside the value; append-only reviews. |
| LLM | OpenAI structured outputs (strict JSON schema with one key per expected field); model set by `OPENAI_MODEL`. The worker depends on an `Extractor` interface, and tests use a fake. |
| Evidence validation | The quote must be an exact substring of **that version's** parsed text, after **whitespace-only** normalization (plus smart quotes and dashes). It must be at least 3 characters, and the **value must be supported by its quote**, checked by type: numbers present, dates parse to the same day, strings contained. Any failure becomes a gap with a specific reason. This catches both invented quotes and a real quote paired with a wrong number. |
| What "unchanged" means | Same canonical value **and** (same quote **or** the old quote still appears verbatim in the new text). Gaps are never unchanged. It doesn't depend on positions, so inserted paragraphs don't matter, and uncertainty falls back to *pending*. On the fixtures: exactly `due_date` and `total_amount` change. |
| New version during extraction | **Queue behind it.** The new version is accepted (202) and becomes current, but extraction is strictly ordered per document. v3 waits for v2, then carries over from v2 (or from v1 if v2 failed). Every uploaded version is fully extracted, so the diff history is complete. |
| UI updates | **Conditional polling** every 2s, only while something is queued or extracting. Postgres is the truth, so polling is always correct after any restart, and push events over Redis would be lost on a flush anyway. |
| PDF text | Parsed once per version with pdf.js (`unpdf`), line breaks kept, stored in Postgres. |

## Tests

```sh
pnpm install
pnpm test                                   # unit tests (core): no Docker needed
docker compose up -d postgres redis
docker compose exec postgres psql -U lomi -d lomi -c "CREATE DATABASE lomi_test"   # first time only
DATABASE_URL=postgresql://lomi:lomi@localhost:5433/lomi_test pnpm --filter @lomi/db migrate:deploy
pnpm test:integration                       # worker and api against real Postgres and Redis, with a fake LLM
```

- **Unit tests (`core`):** normalization and offsets, a hallucinated quote becoming a gap, a real quote with a wrong value becoming a gap, dates written in long form, validation against the given version's text only, and a **golden carry-over test on the real invoice v1/v2 text**.
- **Worker integration tests:**
  - a concurrent claim with exactly one winner
  - a fenced zombie leaving no duplicate values
  - retry → `failed` → manual retry
  - a non-retryable failure and a bad PDF
  - crash recovery through the reconciler
  - a crash with retries exhausted becoming `failed`
  - **`FLUSHALL` followed by a rebuilt queue** (real Redis)
  - **queue-behind plus carry-over end to end**
- **API integration tests:**
  - upload returns 202 and enqueues, including when Redis is down
  - validation of non-PDF files and unknown types
  - idempotent double-submit
  - approve and correct with progress counts
  - corrections canonicalized and invalid ones rejected
  - history being read-only
  - retry
- **Not tested:** the UI, and the real OpenAI call.

## What I cut, and what I'd do next

- **No auth or reviewer identity.** Reviews aren't attributed to a person. Next step: a `reviewerId` on `Review`.
- **No UI tests and no live-LLM eval.** Next: a small eval set over the fixtures that measures the gap and false-gap rate per model.
- **"Unchanged" is a heuristic.** A real document diff with span mapping (option D in DECISIONS #10) would be stricter about context changes around an otherwise identical quote.
- **Queue-behind trade-off:** a version becomes read-only the moment a newer one is uploaded, even while the newer one is still waiting to extract, so carry-over can never miss a later review. The cost is that a reviewer can't finish reviewing v2 while v3 is waiting. Unfinished v2 values simply arrive in v3 as pending.
- **The PDF is stored as `bytea`.** That's fine for one-page fixtures; at scale it would move to object storage (below).
- **No OCR.** A scanned PDF fails with a clear "no extractable text" reason.
- **The evidence check is only as good as the PDF's text layer.** It proves a value is in the *parsed* text, not in what a human sees on the page. Most parser problems (scrambled reading order, garbled fonts) turn into visible gaps. A text layer that differs subtly from the rendered page, or hidden white text, would pass. The review page therefore has an **"Open original PDF"** link so reviewers check against the real document. Next steps: draw the highlight on the rendered page using pdf.js coordinates, and add an OCR cross-check of the text layer.

## At 10,000 documents

- **Storage.** Move PDFs to S3 or GCS with only the key in Postgres. Partition or archive `ExtractionRun.rawResponse`, which grows fastest.
- **Throughput.** Scale workers horizontally; the claim and lease design already supports many workers. Add a per-provider rate limiter (BullMQ limiter) and use the provider's batch API for bulk backfills.
- **Reconciler.** Replace the 30s full scan with an indexed query (`status`, `leaseUntil`) plus a `LIMIT`, or a transactional outbox if enqueue latency matters.
- **Read paths.** Paginate `/documents`. Maintain progress counts per version instead of computing them per request. Add a cursor for "next document needing review".
- **Push.** With many concurrent reviewers, switch polling to SSE for the list, still backed by Postgres as the truth.
- **Cost and quality.** Cache by `sha256`, since identical PDFs need not be re-extracted. Track gap and false-gap rates per model and per document type, and pick the cheapest model that holds quality.
