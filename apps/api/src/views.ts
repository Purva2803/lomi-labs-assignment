/** Read models: shape Postgres rows into what the API returns. */
import type { PrismaClient, Review } from "@lomi/db";

export interface Progress {
  total: number;
  pending: number;
  approved: number;
  corrected: number;
  carried_over: number;
  gaps: number;
}

/**
 * Buckets are disjoint and sum to `total`:
 *   carried_over = latest review was carried from the previous version
 *   approved / corrected = reviewed directly on this version
 *   pending = needs a reviewer
 * `gaps` is an overlay count (gaps are also pending until reviewed).
 */
export async function progressFor(db: PrismaClient, versionId: string): Promise<Progress> {
  const rows = await db.extractedValue.findMany({
    where: { versionId },
    select: { reviewState: true, carriedOver: true, value: true },
  });
  const p: Progress = { total: rows.length, pending: 0, approved: 0, corrected: 0, carried_over: 0, gaps: 0 };
  for (const r of rows) {
    if (r.value === null) p.gaps++;
    if (r.carriedOver) p.carried_over++;
    else p[r.reviewState]++;
  }
  return p;
}

function reviewView(r: Review | undefined) {
  if (!r) return null;
  return {
    id: r.id,
    action: r.action,
    correctedValue: r.correctedValue,
    note: r.note,
    carriedFromReviewId: r.carriedFromReviewId,
    createdAt: r.createdAt,
  };
}

export async function currentVersion(db: PrismaClient, documentId: string) {
  return db.documentVersion.findFirst({ where: { documentId }, orderBy: { version: "desc" } });
}

const versionSelect = {
  id: true,
  version: true,
  status: true,
  attempts: true,
  error: true,
  fileName: true,
  createdAt: true,
  extractedAt: true,
} as const;

export async function listDocuments(db: PrismaClient) {
  const docs = await db.document.findMany({
    orderBy: { createdAt: "asc" },
    include: { versions: { orderBy: { version: "desc" }, take: 1, select: versionSelect } },
  });
  return Promise.all(
    docs.map(async (d) => {
      const cur = d.versions[0]!;
      return {
        id: d.id,
        type: d.type,
        title: d.title,
        currentVersion: cur,
        progress: await progressFor(db, cur.id),
      };
    }),
  );
}

export async function documentDetail(db: PrismaClient, documentId: string, versionNumber?: number) {
  const doc = await db.document.findUnique({
    where: { id: documentId },
    include: { versions: { orderBy: { version: "desc" }, select: versionSelect } },
  });
  if (!doc) return null;
  const current = doc.versions[0]!;
  const selected = versionNumber === undefined ? current : doc.versions.find((v) => v.version === versionNumber);
  if (!selected) return null;

  const version = await db.documentVersion.findUniqueOrThrow({
    where: { id: selected.id },
    select: {
      parsedText: true,
      values: {
        orderBy: { createdAt: "asc" },
        include: {
          reviews: { orderBy: { createdAt: "desc" } },
          previousValue: {
            include: {
              reviews: { orderBy: { createdAt: "desc" }, take: 1 },
              version: { select: { version: true } },
            },
          },
        },
      },
      runs: { orderBy: { startedAt: "desc" }, take: 1, select: { id: true, model: true, status: true, error: true, startedAt: true } },
    },
  });

  const values = version.values.map((v) => {
    const latest = v.reviews[0];
    const prev = v.previousValue;
    const prevReview = prev?.reviews[0];
    return {
      id: v.id,
      field: v.field,
      fieldType: v.fieldType,
      value: v.value,
      effectiveValue: latest?.action === "correct" ? latest.correctedValue : v.value,
      evidence: v.evidence,
      evidenceStart: v.evidenceStart,
      evidenceEnd: v.evidenceEnd,
      gapReason: v.gapReason,
      comparison: v.comparison,
      reviewState: v.reviewState,
      carriedOver: v.carriedOver,
      latestReview: reviewView(latest),
      reviewHistory: v.reviews.map(reviewView),
      previous: prev
        ? {
            version: prev.version.version,
            value: prev.value,
            effectiveValue: prevReview?.action === "correct" ? prevReview.correctedValue : prev.value,
            evidence: prev.evidence,
            gapReason: prev.gapReason,
            review: reviewView(prevReview),
          }
        : null,
    };
  });

  return {
    id: doc.id,
    type: doc.type,
    title: doc.title,
    currentVersion: current,
    version: { ...selected, isCurrent: selected.id === current.id, parsedText: version.parsedText, latestRun: version.runs[0] ?? null },
    versions: doc.versions,
    values,
    progress: await progressFor(db, selected.id),
  };
}
