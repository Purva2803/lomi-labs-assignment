/**
 * Extraction coordination. Postgres owns all job state; Redis only delivers
 * "please look at version X" signals (DECISIONS.md #5–#7, #11).
 *
 *  claim     conditional UPDATE: queued, or extracting with an expired lease;
 *            blocked while an earlier version of the same document is in flight.
 *            Sets a fencing token (activeRunId) and a lease.
 *  heartbeat extends the lease while we still own the version.
 *  finalize  ONE transaction: re-check the token, insert all values (+ carried
 *            reviews), mark extracted. A fenced run writes nothing.
 *  fail      retryable → back to queued (bounded by MAX_ATTEMPTS); else failed.
 *  reconcile re-enqueues from Postgres (boot + interval) — this is what makes a
 *            Redis FLUSHALL or a lost enqueue harmless.
 */
import { randomUUID } from "node:crypto";
import {
  HEARTBEAT_MS,
  LEASE_MS,
  MAX_ATTEMPTS,
  compareValues,
  validateExtraction,
  type FieldType,
} from "@lomi/core";
import type { Prisma, PrismaClient, ReviewState } from "@lomi/db";
import { ExtractionError, toExtractionError } from "./errors.js";
import { buildPrompt, type Extractor } from "./extractor.js";

export interface Deps {
  db: PrismaClient;
  extractor: Extractor;
  parsePdf: (bytes: Uint8Array) => Promise<string>;
  /** Enqueue a wake-up signal. Best-effort: failures are logged, the reconciler covers them. */
  enqueue: (versionId: string, attempts: number, delayMs?: number) => Promise<void>;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  heartbeatMs?: number;
}

export interface Claim {
  versionId: string;
  documentId: string;
  attempt: number;
  runId: string;
}

export async function claimVersion(db: PrismaClient, versionId: string): Promise<Claim | null> {
  const runId = randomUUID();
  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string; documentId: string; attempts: number }[]>`
      UPDATE "DocumentVersion" v
         SET status = 'extracting',
             attempts = v.attempts + 1,
             "leaseUntil" = now() + make_interval(secs => ${LEASE_MS / 1000}),
             "activeRunId" = ${runId},
             "updatedAt" = now()
       WHERE v.id = ${versionId}
         AND v.attempts < ${MAX_ATTEMPTS}
         AND (v.status = 'queued' OR (v.status = 'extracting' AND v."leaseUntil" < now()))
         AND NOT EXISTS (
               SELECT 1 FROM "DocumentVersion" p
                WHERE p."documentId" = v."documentId"
                  AND p.version < v.version
                  AND p.status IN ('queued', 'extracting'))
      RETURNING v.id, v."documentId", v.attempts`;
    const row = rows[0];
    if (!row) return null;
    // A previous run of this version that never finished (crash) is now dead.
    await tx.extractionRun.updateMany({
      where: { versionId, status: "running" },
      data: { status: "failed", error: "interrupted: lease expired", finishedAt: new Date() },
    });
    await tx.extractionRun.create({ data: { id: runId, versionId, attempt: row.attempts } });
    return { versionId, documentId: row.documentId, attempt: row.attempts, runId };
  });
}

export async function heartbeat(db: PrismaClient, claim: Claim): Promise<boolean> {
  const n = await db.$executeRaw`
    UPDATE "DocumentVersion"
       SET "leaseUntil" = now() + make_interval(secs => ${LEASE_MS / 1000})
     WHERE id = ${claim.versionId} AND "activeRunId" = ${claim.runId} AND status = 'extracting'`;
  return n === 1;
}

/** Lock the version row and check we still hold the fencing token. */
async function lockIfOwner(tx: Prisma.TransactionClient, claim: Claim) {
  const rows = await tx.$queryRaw<{ status: string; activeRunId: string | null; attempts: number }[]>`
    SELECT status, "activeRunId", attempts FROM "DocumentVersion" WHERE id = ${claim.versionId} FOR UPDATE`;
  const row = rows[0];
  return row && row.status === "extracting" && row.activeRunId === claim.runId ? row : null;
}

export type FinalizeResult = "extracted" | "fenced";

export async function finalize(
  db: PrismaClient,
  claim: Claim,
  input: { type: string; text: string; values: ReturnType<typeof validateExtraction>; rawResponse: string },
): Promise<FinalizeResult> {
  return db.$transaction(async (tx) => {
    if (!(await lockIfOwner(tx, claim))) {
      await tx.extractionRun.update({
        where: { id: claim.runId },
        data: { status: "fenced", rawResponse: input.rawResponse, finishedAt: new Date(), error: "lost ownership; result discarded" },
      });
      return "fenced";
    }
    const self = await tx.documentVersion.findUniqueOrThrow({ where: { id: claim.versionId }, select: { version: true } });
    // Carry-over source: the most recent EXTRACTED version before this one.
    const prev = await tx.documentVersion.findFirst({
      where: { documentId: claim.documentId, version: { lt: self.version }, status: "extracted" },
      orderBy: { version: "desc" },
      include: { values: { include: { reviews: { orderBy: { createdAt: "desc" }, take: 1 } } } },
    });

    const valueRows: Prisma.ExtractedValueCreateManyInput[] = [];
    const reviewRows: Prisma.ReviewCreateManyInput[] = [];
    for (const v of input.values) {
      const prevValue = prev?.values.find((p) => p.field === v.field);
      const comparison = compareValues(v.fieldType as FieldType, prevValue, v, input.text);
      const carried = comparison === "unchanged" ? prevValue?.reviews[0] : undefined;
      const id = randomUUID();
      const reviewState: ReviewState = carried ? (carried.action === "approve" ? "approved" : "corrected") : "pending";
      valueRows.push({
        id,
        versionId: claim.versionId,
        runId: claim.runId,
        field: v.field,
        fieldType: v.fieldType,
        value: v.value,
        evidence: v.evidence,
        evidenceStart: v.evidenceStart,
        evidenceEnd: v.evidenceEnd,
        gapReason: v.gapReason,
        comparison,
        previousValueId: prevValue?.id ?? null,
        reviewState,
        carriedOver: Boolean(carried),
      });
      if (carried) {
        reviewRows.push({
          valueId: id,
          action: carried.action,
          correctedValue: carried.correctedValue,
          note: carried.note,
          carriedFromReviewId: carried.id,
        });
      }
    }
    // @@unique(versionId, field) is the last-resort backstop against duplicates.
    await tx.extractedValue.createMany({ data: valueRows });
    if (reviewRows.length) await tx.review.createMany({ data: reviewRows });
    await tx.documentVersion.update({
      where: { id: claim.versionId },
      data: { status: "extracted", leaseUntil: null, activeRunId: null, error: null, extractedAt: new Date() },
    });
    await tx.extractionRun.update({
      where: { id: claim.runId },
      data: { status: "succeeded", rawResponse: input.rawResponse, finishedAt: new Date() },
    });
    return "extracted";
  });
}

export async function recordFailure(
  deps: Deps,
  claim: Claim,
  err: ExtractionError,
): Promise<"retrying" | "failed" | "fenced"> {
  const outcome = await deps.db.$transaction(async (tx) => {
    const row = await lockIfOwner(tx, claim);
    await tx.extractionRun.update({
      where: { id: claim.runId },
      data: {
        status: row ? "failed" : "fenced",
        error: err.message,
        rawResponse: err.rawResponse,
        finishedAt: new Date(),
      },
    });
    if (!row) return "fenced" as const;
    const retry = err.retryable && row.attempts < MAX_ATTEMPTS;
    await tx.documentVersion.update({
      where: { id: claim.versionId },
      data: retry
        ? { status: "queued", leaseUntil: null, activeRunId: null, error: `attempt ${row.attempts} failed, retrying: ${err.message}` }
        : { status: "failed", leaseUntil: null, activeRunId: null, error: err.message },
    });
    return retry ? ("retrying" as const) : ("failed" as const);
  });
  if (outcome === "retrying") await safeEnqueue(deps, claim.versionId, claim.attempt, 2 ** claim.attempt * 1000);
  return outcome;
}

async function safeEnqueue(deps: Deps, versionId: string, attempts: number, delayMs?: number) {
  try {
    await deps.enqueue(versionId, attempts, delayMs);
  } catch (err) {
    deps.log?.("enqueue failed; reconciler will retry", { versionId, error: String(err) });
  }
}

/** After a version reaches a terminal state, wake the next queued version of the same document. */
export async function enqueueNextForDocument(deps: Deps, documentId: string) {
  const next = await deps.db.documentVersion.findFirst({
    where: { documentId, status: "queued" },
    orderBy: { version: "asc" },
    select: { id: true, attempts: true },
  });
  if (next) await safeEnqueue(deps, next.id, next.attempts);
}

export type ProcessResult = "not-claimed" | FinalizeResult | "retrying" | "failed";

/** The job handler: everything that can go wrong ends as a state in Postgres. */
export async function processVersion(deps: Deps, versionId: string): Promise<ProcessResult> {
  const { db } = deps;
  const claim = await claimVersion(db, versionId);
  if (!claim) return "not-claimed";
  deps.log?.("claimed", { versionId, attempt: claim.attempt });

  const hb = setInterval(() => {
    heartbeat(db, claim).catch((e) => deps.log?.("heartbeat failed", { versionId, error: String(e) }));
  }, deps.heartbeatMs ?? HEARTBEAT_MS);
  let result: ProcessResult;
  try {
    const version = await db.documentVersion.findUniqueOrThrow({
      where: { id: versionId },
      include: { document: { select: { type: true } } },
    });
    let text = version.parsedText;
    if (text === null) {
      text = await deps.parsePdf(version.pdf);
      // Parsed text is write-once per version.
      await db.documentVersion.updateMany({ where: { id: versionId, parsedText: null }, data: { parsedText: text } });
    }
    const type = version.document.type;
    const prompt = buildPrompt(type, text);
    await db.extractionRun.update({
      where: { id: claim.runId },
      data: { model: deps.extractor.model, prompt: `SYSTEM:\n${prompt.system}\n\nUSER:\n${prompt.user}` },
    });
    const { output, rawResponse } = await deps.extractor.extract(type, text, prompt);
    const values = validateExtraction(type, output, text);
    result = await finalize(db, claim, { type, text, values, rawResponse });
  } catch (err) {
    const e = toExtractionError(err);
    deps.log?.("extraction error", { versionId, retryable: e.retryable, error: e.message });
    result = await recordFailure(deps, claim, e);
  } finally {
    clearInterval(hb);
  }
  deps.log?.("done", { versionId, result });
  if (result !== "retrying") await enqueueNextForDocument(deps, claim.documentId);
  return result;
}

/**
 * Make Redis agree with Postgres. Runs on worker boot and on an interval.
 *  - lease-expired `extracting` rows with no attempts left → `failed` (visible, retryable)
 *  - `queued` rows and lease-expired rows with attempts left → enqueue
 */
export async function reconcile(deps: Deps): Promise<{ failed: number; enqueued: number }> {
  const { db } = deps;
  const failed = await db.$executeRaw`
    UPDATE "DocumentVersion"
       SET status = 'failed', "leaseUntil" = NULL, "activeRunId" = NULL, "updatedAt" = now(),
           error = 'extraction was interrupted (worker stopped) and retries are exhausted'
     WHERE status = 'extracting' AND "leaseUntil" < now() AND attempts >= ${MAX_ATTEMPTS}`;
  const todo = await db.$queryRaw<{ id: string; attempts: number }[]>`
    SELECT id, attempts FROM "DocumentVersion"
     WHERE status = 'queued' OR (status = 'extracting' AND "leaseUntil" < now())
     ORDER BY "createdAt"`;
  for (const v of todo) await safeEnqueue(deps, v.id, v.attempts);
  return { failed, enqueued: todo.length };
}
