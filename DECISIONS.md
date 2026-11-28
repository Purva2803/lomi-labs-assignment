# Decisions

A running log of design decisions, made one at a time in build order. Each entry: the options considered, what we chose, and why.

---

## 1. Monorepo / package layout

**Options considered**
- **A. `apps/{api,worker,web}` + `packages/{core,db}`**: worker is its own process; pure domain logic is isolated from the database.
- **B. `apps/{server,web}` + `packages/shared`**: API and worker are two entrypoints of one package, and types, db and logic share one package.
- **C. Fine-grained (6–7 packages)**: separate `extraction`, `llm`, `api-client` and `config` packages.

**Chosen: A**

```
apps/
  api/      HTTP only: validates, writes Postgres, enqueues jobs
  worker/   BullMQ consumer: parse PDF, call LLM, persist results
  web/      React review UI
packages/
  core/     pure TS, no I/O: field definitions, zod schemas,
            evidence validation, carry-over diff
  db/       schema, migrations, client, seed
```

**Why**
- **The worker is a separate process and container.** The API and the worker can crash or restart independently, so the "kill a container mid-extraction" test exercises a real boundary. A slow LLM call can never block HTTP.
- **The riskiest logic is pure.** Evidence validation and deciding what "unchanged" means are the two behaviors the graders test hardest. Because `core` does no I/O, these run as fast unit tests with no Docker.
- **`db` is shared by the API and the worker,** so there is one schema and one migration history.
- **C was rejected.** Its config overhead buys little at this size, given the time we have.
- B was rejected because its boundaries are muddier, and the brief explicitly evaluates package boundaries.

---

## 2. Backend framework

**Options considered:** Fastify, Express, NestJS.

**Chosen: Fastify**

**Why**
- It has first-class TypeScript support and built-in request validation.
- `@fastify/multipart` handles PDF uploads.
- `app.inject()` runs HTTP tests in-process, with no port and no supertest.
- **NestJS was rejected.** Its DI and decorator boilerplate isn't worth it for about 6 endpoints, even though `@nestjs/bullmq` is nice.
- **Express was rejected.** Its typing is weaker, and validation and multipart support have to be bolted on.

---

## 3. ORM

**Options considered:** Prisma, Drizzle, raw SQL (pg/Kysely).

**Chosen: Prisma**

**Why**
- It's the team's stack per the JD.
- `schema.prisma` is a readable single source for the schema review.
- `prisma migrate deploy` slots cleanly into `docker compose up`.
- **Known gaps:** Prisma has no general `ON CONFLICT` and no `FOR UPDATE SKIP LOCKED`. Idempotency will rest on **unique constraints**, using `createMany({ skipDuplicates })`, `upsert`, or catching P2002. Where we need row locks or a conditional claim, we'll use `$executeRaw` or `updateMany` with a `where` guard. The constraint, not the app code, is what guarantees no duplicates.

---

## 4. Schema & correction model

**Options considered**
- **Annotation with append-only reviews.**
- **Replace in place:** the correction overwrites the value, and the original is kept in a column.
- **Annotation with a single review per value:** the review row is upserted.

**Chosen: annotation with append-only reviews.** A correction lives *beside* the extracted value and never replaces it.

```
Document(id, type, title)            -- current version = highest version number (no circular FK)
DocumentVersion(id, documentId, version, sha256, parsedText,
                status, attempts, error, supersededAt)     @@unique(documentId, version)
ExtractionRun(id, versionId, prompt, rawResponse, error, startedAt, finishedAt)
ExtractedValue(id, versionId, field, value?, evidence?, gapReason?,
               reviewState: pending|approved|corrected,
               carriedOver, previousValueId?)               @@unique(versionId, field)
Review(id, valueId, action: approve|correct, correctedValue?, note?,
       carriedFromReviewId?, createdAt)                     -- append-only
```

**Why**
- **Provenance.** `ExtractedValue` is exactly what the LLM said plus the verified evidence, and it is never mutated by a human. The *effective value* is `latestReview.correctedValue ?? value`. The API and the UI both show "LLM said X → reviewer corrected to Y", which keeps the two consistent.
- **Audit trail.** `Review` is append-only. If a reviewer changes their mind, the earlier decision stays visible.
- **Fast counts.** `reviewState` on the value is a denormalized cache of the latest review, so `/progress` is a single `GROUP BY`. It is written in the same transaction as the review insert.
- **Carry-over is just data.** The new version gets its own `ExtractedValue` rows, so nothing from version N is touched. A carried-over value gets `carriedOver = true`, `previousValueId → old value`, and a *new* `Review` row with `carriedFromReviewId → old review`. A changed value gets `previousValueId` but no review, so it is `pending`, and the UI shows the previous value and review through the link.
- **Version N always has version N's text.** `parsedText` is stored per version and immutable. Evidence validation and the review UI for version N always read from it.
- **Replace in place was rejected.** It loses history and blurs what the LLM said versus what a human said. **A single review per value was rejected** because it loses history for little saving.
- **PDF storage.** PDF bytes are stored as `bytea` on `DocumentVersion`. The documents are one page each, so there's no need for a shared volume between the api and worker containers, and Postgres stays the one system of record. At scale they would move to object storage, with a key kept in Postgres.

---

## 5. Job state & the Redis/Postgres boundary

**Options considered**
- **A.** Postgres is the source of truth, and Redis only carries a wake-up signal.
- **B.** A, plus a transactional outbox.
- **C.** BullMQ owns job state.

**Chosen: A. Postgres owns all job state, and Redis is only a signal.**

- **Postgres** (`DocumentVersion`) holds `status` (`queued|extracting|extracted|failed`), `attempts`, `leaseUntil` and `error`. Every `ExtractionRun` (prompt, raw response, error) is also there. Everything a user can see lives in Postgres.
- **Redis/BullMQ** holds only "please process version X". Its job id is derived from `versionId`, so duplicate enqueues collapse.
- **Claiming a job** is a conditional `UPDATE`: `status='queued'`, *or* `status='extracting' AND leaseUntil < now()`. Exactly one worker wins, and every other delivery is a no-op.
- **A reconciler** runs on worker boot and every ~30s. It finds `queued` rows and lease-expired `extracting` rows in Postgres and re-enqueues them.

**Why**
- One recovery path covers every failure mode: `FLUSHALL`, a lost enqueue (the API committed but crashed before `queue.add`), a worker killed mid-job, or Redis being down at upload time. Postgres says what should happen, and the reconciler makes Redis agree.
- Redis can be wiped at any time without losing anything a user can see.
- **B was rejected.** The reconciler already closes the commit-then-enqueue gap, so an outbox adds a table and a relay for no additional guarantee. It's worth revisiting if enqueue latency after a Redis outage matters, since the reconciler interval bounds that delay.
- **C was rejected.** `FLUSHALL` would erase job state and leave documents stuck, which fails a stated requirement.

---

## 6. Crash / flush recovery policy

**Options considered**
- **A.** Bounded auto-retry, plus a manual Retry button.
- **B.** Fail fast, and always require a manual retry.
- **C.** Unlimited retries with backoff.

**Chosen: A**

- **The lease is 60s, and the worker heartbeats it every ~20s while working.** A killed worker is detected within about a minute, and a slow but healthy LLM call is never stolen.
- **Retries are capped.** Retryable failures (a crash or lease expiry, LLM timeouts or 5xx, malformed LLM output) are retried by the reconciler up to **3 attempts**. After that the version goes to `failed` with the error.
- **Non-retryable failures fail immediately.** Examples are an unparseable PDF or a PDF with no text.
- **`POST /documents/:id/retry`** moves a `failed` current version back to `queued` with `attempts = 0`, and the UI shows a Retry button.

**Why**
- A routine `docker compose restart` should heal itself without a human. B would turn every restart into manual work.
- A permanently broken document must stop costing LLM money and must become *visibly* `failed`. C hides failure and loops forever.
- **After `FLUSHALL` and a restart,** the reconciler finds `queued` and lease-expired `extracting` rows in Postgres and re-enqueues them. Nothing depends on Redis contents.

---

## 7. Duplicate prevention

**Options considered**
- **A.** A fencing token, a unique constraint, and a single-transaction finalize.
- **B.** The unique constraint alone, with `skipDuplicates`.
- **C.** Delete-and-replace.

**Chosen: A (defense in depth)**

1. **Claiming a job** creates an `ExtractionRun` and sets `DocumentVersion.activeRunId = run.id`. That id is the fencing token.
2. **Finalizing is one transaction.** It locks the version row and checks `activeRunId == myRunId AND status = 'extracting'`. It inserts all values and sets `status = 'extracted'`. If the token doesn't match, the result is discarded: the run row keeps its raw response for debugging, but no values are written.
3. **`@@unique(versionId, field)`** is the last-resort backstop. Even a bug in (2) cannot produce two values for one field.
4. **Double uploads.** If an uploaded PDF's sha256 equals the document's latest version, the endpoint returns that existing version instead of creating a new one. A Retry on a version that's already `queued`, `extracting` or `extracted` is a no-op (409 for `extracted`).

**Why**
- The dangerous case is a **zombie worker**. Its lease expired because of a GC pause or network stall, another worker re-claimed the job, and then both finish. Fencing makes the second finalize a no-op instead of a race.
- Values are written all-or-nothing, so a crash mid-write never leaves a half-extracted version.
- **C was rejected.** Deleting values would orphan or cascade the reviews that point at them, which contradicts append-only reviews.

---

## 8. LLM provider & prompt

**Options considered:** Claude Opus 5.5, Sonnet 5.5 or Haiku 5.5 (Anthropic), or OpenAI.

**Chosen: OpenAI.** The model is configurable through `OPENAI_MODEL`.

**Why**
- An OpenAI key is already available, and usage is limited to demo testing.
- The design is provider-agnostic. The worker depends on an `Extractor` interface, so switching providers means one new adapter.

**Design**
- **One call per document version.** The input is the version's parsed text plus that document type's field list from `expected-fields.json`.
- **Structured outputs.** A zod schema is turned into a strict JSON-schema response format, so the response always parses. For each field the model returns `{ field, value: string | null, evidence: string | null, gap_reason: string | null }`.
- **Prompt rules:**
  - Copy the evidence *character for character* from the document.
  - Evidence should be the shortest passage that contains the value.
  - If a field isn't present, return `value: null` with a `gap_reason`. Never infer or compute a value.
- **We never trust the model's own claim.** Evidence is always re-validated in code (decision 9).
- **Stored for debugging.** The full prompt, the raw response, the model name and token usage are saved on `ExtractionRun`.
- **Keys and tests.** The key lives in a git-ignored `.env`. Tests use a deterministic fake `Extractor`, so CI needs no key and costs nothing.

---

## 8a. The API key is not a hard dependency

**Requested by the user:** the key should not be a hard dependency, and the app should show example values without it.

**Chosen:** when `OPENAI_API_KEY` is unset, the worker uses an **offline demo extractor**.
- It is a set of label patterns tuned to the three fixture document types, behind the same `Extractor` interface.
- It is **not an LLM**. Every run is recorded with `model = "offline-demo"`, and the review UI shows a banner saying so.
- Its output goes through the **same** evidence validation and carry-over logic. A field it can't find, such as the market report's `median_household_income`, becomes a gap with a reason.
- When a key is set, OpenAI is always used, so the offline extractor never silently replaces the LLM.

**Why**
- Anyone can `docker compose up` and click through the whole flow without a key: review, a v2 upload with carry-over, gaps, and failure and retry.
- The brief's "LLM-based, not optional" requirement still holds, because the real path is the default whenever a key exists, and the demo path is labelled everywhere it appears.
- **Rejected:**
  - A local LLM (Ollama): a multi-GB download and slow on CPU.
  - Failing when there's no key: the earlier behavior, and nothing to demo.

---

## 9. Evidence validation

**Options considered**
- **A.** Verbatim after whitespace normalization.
- **B.** A, plus a check that the value is supported by its quote.
- **C.** Byte-exact substring.
- **D.** Fuzzy similarity.

**Chosen: B. Verbatim after whitespace-only normalization, plus a value-supported-by-quote check.**

- **Normalization** is applied to both the document text and the quote. It covers NFKC, smart quotes and dashes mapped to ASCII, NBSP to a space, collapsed whitespace runs, and trimming. *Nothing else* is normalized: no case folding, punctuation stripping or fuzzy matching. After that, the quote must be an exact substring of **this version's** stored `parsedText`.
- **Offsets.** The matched span is mapped back to `evidenceStart` and `evidenceEnd` in the original text, for highlighting.
- **Minimum length.** The quote must be at least 3 characters, so a quote like `"$"` can't match by accident.
- **The value must be supported by its quote,** checked by type:
  - `money`, `number` and `percent`: the value's digits appear in the quote.
  - `date`: the quote contains a date that parses to the same day, so "March 1, 2025" matches `2025-03-01`.
  - `string`: the value appears in the quote, ignoring case.
- **Any failure becomes a gap** with a specific reason: `"evidence not found in document text"`, `"evidence too short"` or `"value not supported by evidence"`. The rejected quote is kept in the run's raw response for debugging but never shown as evidence.

**Why**
- PDF text extraction rewraps lines, so whitespace-only normalization avoids false gaps without loosening what "verbatim" means.
- **The value check closes a real hole.** A model can quote a genuine line (`Total Due: $5,230.29`) but put a different number in `value`. A substring check alone would accept that.
- **D was rejected.** Similarity scores can't tell `$12,450` from `$12,540`, which defeats the point of the check.
- **C was rejected.** It produces noisy false gaps on line breaks.

---

## 10. What "unchanged" means for carry-over

**Options considered**
- **A.** Same value, and the old quote is still present in the new text.
- **B.** An identical normalized quote.
- **C.** A hash of a context window around the evidence.
- **D.** A full document diff with span mapping.

**Chosen: A.** A field is *unchanged* between the previous version P and the new version N exactly when all of these hold:

```
P.value != null && N.value != null                      // gaps are never "unchanged"
&& norm(N.value) == norm(P.value)                       // the LLM's extracted values, not corrections
&& ( norm(N.evidence) == norm(P.evidence)               // same quote, or
     || norm(N.parsedText).includes(norm(P.evidence)) ) // the old quote still exists verbatim in N
```

- **Unchanged and P was reviewed:** a new `Review` is created on N's value, copying P's latest review with `carriedFromReviewId`. The value gets `carriedOver = true`, and `reviewState` mirrors the copied review (approved or corrected).
- **Unchanged but P was never reviewed:** N's value stays `pending`. There is no review to carry.
- **Changed, or a gap on either side:** `pending`, with `previousValueId → P's value`. The UI shows P's value and P's review beside it.
- **The comparison is always against the most recent extracted version** of the document (see decision 11).

**Why**
- **It doesn't depend on positions.** In invoice v2 a new paragraph shifts all later text, and `2025-09-14` appears a second time. Offsets and context windows (C) break, while string presence doesn't.
- **Both halves are needed.** The value check catches a changed fact. The quote check makes sure the passage the reviewer actually looked at still exists unchanged.
- **It tolerates quote drift.** If the LLM picks a slightly different but valid quote for the same fact, the old quote still being present keeps it unchanged. B would send that to re-review for no reason.
- **It fails safe.** Uncertainty goes to `pending`, never to carried over. A false "changed" costs a reviewer a click, while a false "unchanged" silently trusts unreviewed data.
- **Expected on the fixtures:** after uploading invoice v2, exactly `due_date` and `total_amount` go to pending, and `invoice_number`, `issue_date` and `vendor_name` are carried over. This becomes a test.
- **D was rejected** as the most rigorous option but too much code and too many edge cases for the time we have. It's a candidate for "what I'd do next".

---

## 11. A new version arrives while the previous one is still extracting

**Options considered**
- **A. Supersede:** cancel the in-flight version.
- **B. Queue behind it:** extract versions of one document strictly in order.
- **C. Reject** with a 409.

**Chosen: B. Queue behind it.** I recommended A; the choice was B.

**Behavior**
- The upload is accepted immediately (202). The new version (v3) is inserted as `queued` and becomes the document's current version (the highest version number) right away, so the API and UI show "v3 queued, waiting for v2".
- **Extraction is serialized per document.** The worker's claim `UPDATE` only succeeds if no *earlier* version of the same document is `queued` or `extracting`:
  `... AND NOT EXISTS (SELECT 1 FROM "DocumentVersion" p WHERE p."documentId" = v."documentId" AND p.version < v.version AND p.status IN ('queued','extracting'))`.
  A blocked job is a no-op, which is safe because Postgres is the truth. When a version finishes, as either `extracted` or `failed`, the worker immediately enqueues the next queued version of that document, and the reconciler covers any missed hand-off.
- **Carry-over runs along the chain.** When v3 extracts, it compares against the most recent **extracted** version below it: v2 if v2 succeeded, or v1 if v2 failed.
- **`failed` is terminal for ordering.** A failed v2 doesn't block v3 forever. v2 stays visibly `failed` in history. Retry is offered only on the document's current version.

**Why**
- This is my reading of the choice; the user can correct it.
- **Every uploaded version gets fully extracted,** so the version history is complete and each step v1→v2→v3 has its own diff. Nothing a client sent is silently skipped.
- **Ordering is deterministic.** Carry-over always flows through each consecutive pair, which is easier to reason about and audit than a chain that skips versions.
- **The cost is acknowledged:** one LLM call spent on an intermediate version, and v3 waits for v2. On one-page documents that's seconds and cents.

**Consistency rule.** Carry-over is computed once, at extraction time. To make sure it can never miss a review, a version becomes **read-only as soon as a newer version is uploaded**, even if the newer one is still queued. The API returns 409 for reviews on a non-current version. The trade-off is that reviewers can't finish v2 while v3 waits; any v2 values left unreviewed simply arrive in v3 as `pending`.

---

## 12. UI updates: polling vs push

**Options considered:** conditional polling, Server-Sent Events, WebSockets, manual refresh.

**Chosen: conditional polling** with TanStack Query.

- The list and detail queries refetch every 2s **only while** a visible version is `queued` or `extracting`, and stop once everything has finished.
- Review mutations invalidate the affected queries, so approving or correcting a value updates the UI instantly without waiting for a poll.

**Why**
- **The workload doesn't call for push.** Extraction is rare and takes seconds, and most of the time nothing is in flight, so polling costs nothing then.
- **It's as reliable as the data.** Postgres is the truth, and every poll reads it. After an API restart or a Redis flush, the next poll is correct, and there's no event stream to resync.
- **SSE and WebSockets were rejected.** Push events would travel over Redis pub/sub, and a flush or restart drops them, so we'd need polling as a fallback anyway. That's more infrastructure for about 2s of latency saved. Push is worth revisiting with many concurrent reviewers or long-running jobs.

---

## 13. Review UI layout & web stack

**Layout options considered**
- **A.** Attention-sorted rows with a document text panel.
- **B.** A single table in field order.
- **C.** A one-at-a-time review queue.

**Layout chosen: A**

- **A sticky summary bar** shows the document, version and status, plus `⚠ N need review · M carried over · K gaps`.
- **Values are grouped by attention:** Needs review (changed values first) → Gaps → Carried over → Approved/Corrected.
- **Each row** shows the field, the effective value, the source quote and the actions.
  - A corrected value shows "LLM: X → corrected: Y (note)".
  - A changed value shows "previously (vN): X · approved/corrected" inline.
  - A carried-over value has a muted "carried from vN" tag.
  - A gap shows its reason prominently and is never hidden. The reviewer can still supply a value through Correct.
- **The right panel** shows the full parsed text of *this* version, with the selected row's quote highlighted using the stored offsets.
- **Correct** opens an inline form with a value and an optional note.

**Why**
- The brief's bar is that a reviewer can tell *what needs attention within 5 seconds*. Sorting by attention does that, where field order (B) doesn't.
- C hides the overall picture (carried-over values and gaps) and adds navigation state.

**Web stack chosen: Vite + React SPA,** with TanStack Query and React Router. It's served by nginx in compose, which proxies `/api` to the Fastify service.
- **Next.js was rejected.** The API is already a separate service, so Next's server features would be a second backend with an overlapping role and a heavier Docker build.

---

## 14. Test strategy

**Options considered**
- **A.** Unit tests on `core`, plus integration tests against real Postgres and Redis.
- **B.** Unit tests plus a manual checklist.
- **C.** A, plus Playwright end-to-end tests.

**Chosen: A**

- **`packages/core`** uses Vitest and runs without Docker. It covers normalization, evidence validation, the value-supported-by-evidence check, value canonicalization, and the carry-over decision. It includes a **golden test on the real invoice v1/v2 text** asserting that exactly `due_date` and `total_amount` go pending.
- **Integration tests in `apps/worker` and `apps/api`** run against the compose Postgres and Redis with a **fake extractor**. They cover:
  - a concurrent claim with exactly one winner
  - a zombie finalize being fenced, so there are no duplicate values
  - `FLUSHALL` followed by reconciler recovery
  - LLM failure → retries → `failed` → manual retry
  - queue-behind ordering
  - the HTTP endpoints through `app.inject()`
- **`scripts/chaos.sh`** kills the worker mid-extraction and runs `FLUSHALL` against the running stack, then waits for the document to reach a terminal state.
- **Turbo wiring:** `turbo test` runs the unit tests, and `turbo test:integration` needs `docker compose up -d postgres redis`.

**Why**
- The code most likely to break, and the code the graders exercise, is the concurrency, recovery and evidence logic, so that's where tests go.
- The fake LLM keeps tests free and deterministic.
- **C was rejected.** Browser tests cost hours of setup and flakiness for the least risky layer.
