import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams, useSearchParams } from "react-router-dom";
import { api, isInFlight, type DocumentDetail, type ValueView } from "./api";
import { ProgressSummary, StatusBadge } from "./components";

/** Attention order: what needs a human first. (DECISIONS #13) */
function groupValues(values: ValueView[]) {
  const needs = values
    .filter((v) => v.reviewState === "pending" && v.value !== null)
    .sort((a, b) => Number(b.comparison === "changed") - Number(a.comparison === "changed"));
  const gaps = values.filter((v) => v.reviewState === "pending" && v.value === null);
  const carried = values.filter((v) => v.carriedOver);
  const reviewed = values.filter((v) => v.reviewState !== "pending" && !v.carriedOver);
  return [
    { key: "needs", title: "Needs review", items: needs },
    { key: "gaps", title: "Gaps — not found or not verifiable", items: gaps },
    { key: "carried", title: "Carried over — evidence unchanged", items: carried },
    { key: "reviewed", title: "Reviewed", items: reviewed },
  ].filter((g) => g.items.length > 0);
}

export function DocumentDetailPage() {
  const { id = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const versionParam = params.get("version") ? Number(params.get("version")) : undefined;
  const [selected, setSelected] = useState<string | null>(null);

  const doc = useQuery({
    queryKey: ["document", id, versionParam],
    queryFn: () => api.getDocument(id, versionParam),
    refetchInterval: (q) =>
      q.state.data && (isInFlight(q.state.data.version.status) || isInFlight(q.state.data.currentVersion.status)) ? 2000 : false,
  });

  if (doc.isLoading) return <p className="page muted">Loading…</p>;
  if (doc.error || !doc.data) return <p className="page error">{String(doc.error ?? "Not found")}</p>;
  const d = doc.data;
  const readOnly = !d.version.isCurrent || d.version.status !== "extracted";

  return (
    <div className="page detail">
      <div className="summary-bar">
        <div>
          <h1>{d.title}</h1>
          <span className="muted">{d.type}</span>
        </div>
        <div className="summary-right">
          <VersionPicker d={d} onPick={(v) => setParams(v === d.currentVersion.version ? {} : { version: String(v) })} />
          <StatusBadge status={d.version.status} />
          <ProgressSummary p={d.progress} />
        </div>
      </div>

      <StatusBanner d={d} onShowVersion={(v) => setParams({ version: String(v) })} />
      {d.version.latestRun?.model === "offline-demo" && (
        <div className="banner warn">
          Extracted by the <strong>offline demo extractor</strong> (rule-based, not an LLM) because no OPENAI_API_KEY is set.
          Values still passed the same evidence checks. Add a key to .env for real LLM extraction.
        </div>
      )}
      {d.version.isCurrent && <NewVersionUpload documentId={d.id} />}

      <div className="split">
        <section className="values">
          {d.values.length === 0 && d.version.status === "extracted" && <p className="muted">No values.</p>}
          {groupValues(d.values).map((g) => (
            <div key={g.key} className={`group group-${g.key}`}>
              <h2>
                {g.title} <span className="count">{g.items.length}</span>
              </h2>
              {g.items.map((v) => (
                <ValueRow
                  key={v.id}
                  v={v}
                  readOnly={readOnly}
                  selected={selected === v.id}
                  onSelect={() => setSelected(v.id)}
                  documentId={d.id}
                />
              ))}
            </div>
          ))}
        </section>
        <DocumentText
          text={d.version.parsedText}
          value={d.values.find((v) => v.id === selected)}
          version={d.version.version}
          pdfUrl={`/api/documents/${d.id}/versions/${d.version.version}/pdf`}
        />
      </div>
    </div>
  );
}

function VersionPicker({ d, onPick }: { d: DocumentDetail; onPick: (v: number) => void }) {
  return (
    <select value={d.version.version} onChange={(e) => onPick(Number(e.target.value))}>
      {d.versions.map((v) => (
        <option key={v.id} value={v.version}>
          v{v.version} {v.id === d.currentVersion.id ? "(current)" : ""} — {v.status}
        </option>
      ))}
    </select>
  );
}

function StatusBanner({ d, onShowVersion }: { d: DocumentDetail; onShowVersion: (v: number) => void }) {
  const qc = useQueryClient();
  const retry = useMutation({
    mutationFn: () => api.retry(d.id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["document", d.id] }),
  });
  const v = d.version;
  if (!v.isCurrent) {
    return <div className="banner info">Viewing v{v.version} (history, read-only). Current is v{d.currentVersion.version}.</div>;
  }
  const lastExtracted = d.versions.find((x) => x.status === "extracted" && x.version < v.version);
  const waitingOn = d.versions.find((x) => x.version < v.version && isInFlight(x.status));
  if (v.status === "queued" || v.status === "extracting") {
    return (
      <div className="banner info">
        {v.status === "queued"
          ? waitingOn
            ? `v${v.version} is queued behind v${waitingOn.version}, which is still extracting.`
            : `v${v.version} is queued for extraction.`
          : `Extracting v${v.version} (attempt ${v.attempts})…`}
        {v.error && <div className="muted">{v.error}</div>}
        {lastExtracted && (
          <button className="link" onClick={() => onShowVersion(lastExtracted.version)}>
            View v{lastExtracted.version} meanwhile
          </button>
        )}
      </div>
    );
  }
  if (v.status === "failed") {
    return (
      <div className="banner error">
        Extraction failed after {v.attempts} attempt{v.attempts === 1 ? "" : "s"}: {v.error}
        <button onClick={() => retry.mutate()} disabled={retry.isPending}>
          Retry extraction
        </button>
      </div>
    );
  }
  return null;
}

function NewVersionUpload({ documentId }: { documentId: string }) {
  const qc = useQueryClient();
  const [msg, setMsg] = useState<string | null>(null);
  const upload = useMutation({
    mutationFn: (file: File) => api.uploadVersion(documentId, file),
    onSuccess: (r) => {
      setMsg(r.duplicateUpload ? `Same file as v${r.currentVersion.version}; nothing new uploaded.` : null);
      qc.invalidateQueries({ queryKey: ["document", documentId] });
      qc.invalidateQueries({ queryKey: ["documents"] });
    },
  });
  return (
    <div className="new-version">
      <label>
        Upload a revised version:{" "}
        <input
          type="file"
          accept="application/pdf"
          disabled={upload.isPending}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) upload.mutate(f);
            e.target.value = "";
          }}
        />
      </label>
      {upload.isPending && <span className="muted"> Uploading…</span>}
      {upload.error && <span className="error"> {upload.error.message}</span>}
      {msg && <span className="muted"> {msg}</span>}
    </div>
  );
}

function ReviewLabel({ action, correctedValue }: { action: "approve" | "correct"; correctedValue: string | null }) {
  return action === "approve" ? <span className="ok">✓ approved</span> : <span className="corr">✎ corrected to “{correctedValue}”</span>;
}

function ValueRow(props: { v: ValueView; readOnly: boolean; selected: boolean; onSelect: () => void; documentId: string }) {
  const { v, readOnly } = props;
  const qc = useQueryClient();
  const [correcting, setCorrecting] = useState(false);
  const [value, setValue] = useState(v.effectiveValue ?? "");
  const [note, setNote] = useState("");
  const review = useMutation({
    mutationFn: (body: Parameters<typeof api.review>[1]) => api.review(v.id, body),
    onSuccess: () => {
      setCorrecting(false);
      qc.invalidateQueries({ queryKey: ["document", props.documentId] });
      qc.invalidateQueries({ queryKey: ["documents"] });
    },
  });
  const latest = v.latestReview;

  return (
    <div className={`value-row ${props.selected ? "selected" : ""}`} onClick={props.onSelect}>
      <div className="value-head">
        <code className="field">{v.field}</code>
        <span className="ftype">{v.fieldType}</span>
        {v.comparison === "changed" && v.previous && <span className="tag changed">changed since v{v.previous.version}</span>}
        {v.carriedOver && <span className="tag carried">carried from previous version</span>}
      </div>

      <div className="value-body">
        {v.value === null ? (
          <div className="gap">
            <strong>Gap:</strong> {v.gapReason}
          </div>
        ) : (
          <div className="value">
            {latest?.action === "correct" ? (
              <>
                <s className="muted">{v.value}</s> → <strong>{latest.correctedValue}</strong>
              </>
            ) : (
              <strong>{v.value}</strong>
            )}
          </div>
        )}
        {latest?.action === "correct" && v.value === null && (
          <div className="value">
            Reviewer supplied: <strong>{latest.correctedValue}</strong>
          </div>
        )}
        {v.evidence && <blockquote className="evidence">“{v.evidence}”</blockquote>}
        {latest && (
          <div className="review-line">
            <ReviewLabel action={latest.action} correctedValue={latest.correctedValue} />
            {latest.note && <span className="muted"> — {latest.note}</span>}
          </div>
        )}
      </div>

      {v.previous && v.comparison === "changed" && (
        <div className="previous">
          <div className="muted">Previously in v{v.previous.version}:</div>
          <div>
            {v.previous.value === null ? <em>gap ({v.previous.gapReason})</em> : <strong>{v.previous.value}</strong>}
            {v.previous.evidence && <span className="muted"> — “{v.previous.evidence}”</span>}
          </div>
          <div>{v.previous.review ? <ReviewLabel {...v.previous.review} /> : <span className="muted">was not reviewed</span>}</div>
        </div>
      )}

      {!readOnly && (
        <div className="actions" onClick={(e) => e.stopPropagation()}>
          {!correcting ? (
            <>
              <button onClick={() => review.mutate({ action: "approve" })} disabled={review.isPending}>
                {v.value === null ? "Confirm gap" : "Approve"}
              </button>
              <button className="secondary" onClick={() => setCorrecting(true)}>
                {v.value === null ? "Enter value" : "Correct"}
              </button>
            </>
          ) : (
            <form
              className="correct-form"
              onSubmit={(e) => {
                e.preventDefault();
                review.mutate({ action: "correct", correctedValue: value, note: note || undefined });
              }}
            >
              <input autoFocus value={value} onChange={(e) => setValue(e.target.value)} placeholder={`Correct ${v.fieldType}`} />
              <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" />
              <button disabled={!value.trim() || review.isPending}>Save correction</button>
              <button type="button" className="secondary" onClick={() => setCorrecting(false)}>
                Cancel
              </button>
            </form>
          )}
          {review.error && <span className="error">{review.error.message}</span>}
        </div>
      )}
    </div>
  );
}

function DocumentText({ text, value, version, pdfUrl }: { text: string | null; value?: ValueView; version: number; pdfUrl: string }) {
  const markRef = useRef<HTMLElement>(null);
  useEffect(() => {
    markRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [value?.id]);
  // Reviewers verify against the ORIGINAL PDF too: the parsed text is what the model read,
  // so a bad PDF text layer would otherwise "agree with itself".
  const pdfLink = (
    <a className="pdf-link" href={pdfUrl} target="_blank" rel="noreferrer">
      Open original PDF ↗
    </a>
  );
  if (text === null) {
    return (
      <aside className="doc-text">
        <div className="doc-text-head">
          <span className="muted">Document text not parsed yet.</span>
          {pdfLink}
        </div>
      </aside>
    );
  }
  const hasSpan = value && value.evidenceStart !== null && value.evidenceEnd !== null;
  return (
    <aside className="doc-text">
      <div className="doc-text-head">
        <span>
          Parsed text · v{version} {!value && <span className="muted">(click a value to highlight its source)</span>}
        </span>
        {pdfLink}
      </div>
      <pre>
        {hasSpan ? (
          <>
            {text.slice(0, value.evidenceStart!)}
            <mark ref={markRef}>{text.slice(value.evidenceStart!, value.evidenceEnd!)}</mark>
            {text.slice(value.evidenceEnd!)}
          </>
        ) : (
          text
        )}
      </pre>
    </aside>
  );
}
