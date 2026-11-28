import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { api, isInFlight } from "./api";
import { ProgressSummary, StatusBadge } from "./components";

const TYPES = ["invoice", "lease", "market_report"];

export function DocumentList() {
  const docs = useQuery({
    queryKey: ["documents"],
    queryFn: api.listDocuments,
    // Poll only while something is in flight (DECISIONS #12).
    refetchInterval: (q) => (q.state.data?.some((d) => isInFlight(d.currentVersion.status)) ? 2000 : false),
  });

  return (
    <div className="page">
      <h1>Documents</h1>
      <UploadForm />
      {docs.isLoading && <p className="muted">Loading…</p>}
      {docs.error && <p className="error">{String(docs.error)}</p>}
      {docs.data && (
        <table className="doc-table">
          <thead>
            <tr>
              <th>Document</th>
              <th>Type</th>
              <th>Version</th>
              <th>Status</th>
              <th>Review progress</th>
            </tr>
          </thead>
          <tbody>
            {docs.data.map((d) => (
              <tr key={d.id} className={d.progress.pending > 0 ? "row-attn" : undefined}>
                <td>
                  <Link to={`/documents/${d.id}`}>{d.title}</Link>
                </td>
                <td>{d.type}</td>
                <td>v{d.currentVersion.version}</td>
                <td>
                  <StatusBadge status={d.currentVersion.status} />
                </td>
                <td>
                  <ProgressSummary p={d.progress} />
                </td>
              </tr>
            ))}
            {docs.data.length === 0 && (
              <tr>
                <td colSpan={5} className="muted">
                  No documents yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}
    </div>
  );
}

function UploadForm() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [type, setType] = useState("invoice");
  const [title, setTitle] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const upload = useMutation({
    mutationFn: () => api.uploadDocument(type, title, file!),
    onSuccess: (doc) => {
      qc.invalidateQueries({ queryKey: ["documents"] });
      navigate(`/documents/${doc.id}`);
    },
  });

  return (
    <form
      className="upload"
      onSubmit={(e) => {
        e.preventDefault();
        if (file) upload.mutate();
      }}
    >
      <strong>Upload a PDF</strong>
      <select value={type} onChange={(e) => setType(e.target.value)}>
        {TYPES.map((t) => (
          <option key={t}>{t}</option>
        ))}
      </select>
      <input placeholder="Title (optional)" value={title} onChange={(e) => setTitle(e.target.value)} />
      <input type="file" accept="application/pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      <button disabled={!file || upload.isPending}>{upload.isPending ? "Uploading…" : "Upload"}</button>
      {upload.error && <span className="error">{String(upload.error.message)}</span>}
    </form>
  );
}
