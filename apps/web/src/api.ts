/** Thin typed client for the Fastify API (proxied at /api). */

export type VersionStatus = "queued" | "extracting" | "extracted" | "failed";

export interface Progress {
  total: number;
  pending: number;
  approved: number;
  corrected: number;
  carried_over: number;
  gaps: number;
}

export interface VersionSummary {
  id: string;
  version: number;
  status: VersionStatus;
  attempts: number;
  error: string | null;
  fileName: string;
  createdAt: string;
  extractedAt: string | null;
}

export interface ReviewView {
  id: string;
  action: "approve" | "correct";
  correctedValue: string | null;
  note: string | null;
  carriedFromReviewId: string | null;
  createdAt: string;
}

export interface ValueView {
  id: string;
  field: string;
  fieldType: string;
  value: string | null;
  effectiveValue: string | null;
  evidence: string | null;
  evidenceStart: number | null;
  evidenceEnd: number | null;
  gapReason: string | null;
  comparison: "new" | "unchanged" | "changed";
  reviewState: "pending" | "approved" | "corrected";
  carriedOver: boolean;
  latestReview: ReviewView | null;
  reviewHistory: ReviewView[];
  previous: {
    version: number;
    value: string | null;
    effectiveValue: string | null;
    evidence: string | null;
    gapReason: string | null;
    review: ReviewView | null;
  } | null;
}

export interface DocumentListItem {
  id: string;
  type: string;
  title: string;
  currentVersion: VersionSummary;
  progress: Progress;
}

export interface DocumentDetail {
  id: string;
  type: string;
  title: string;
  currentVersion: VersionSummary;
  version: VersionSummary & {
    isCurrent: boolean;
    parsedText: string | null;
    latestRun: { id: string; model: string | null; status: string; error: string | null } | null;
  };
  versions: VersionSummary[];
  values: ValueView[];
  progress: Progress;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body as T;
}

export const api = {
  listDocuments: () => request<DocumentListItem[]>("/documents"),
  getDocument: (id: string, version?: number) =>
    request<DocumentDetail>(`/documents/${id}${version ? `?version=${version}` : ""}`),
  uploadDocument: (type: string, title: string, file: File) => {
    const fd = new FormData();
    fd.append("type", type);
    if (title) fd.append("title", title);
    fd.append("file", file);
    return request<DocumentDetail>("/documents", { method: "POST", body: fd });
  },
  uploadVersion: (id: string, file: File) => {
    const fd = new FormData();
    fd.append("file", file);
    return request<DocumentDetail & { duplicateUpload: boolean }>(`/documents/${id}/versions`, { method: "POST", body: fd });
  },
  retry: (id: string) => request<DocumentDetail>(`/documents/${id}/retry`, { method: "POST" }),
  review: (valueId: string, body: { action: "approve" } | { action: "correct"; correctedValue: string; note?: string }) =>
    request<ReviewView>(`/values/${valueId}/review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
};

export const isInFlight = (s: VersionStatus) => s === "queued" || s === "extracting";
