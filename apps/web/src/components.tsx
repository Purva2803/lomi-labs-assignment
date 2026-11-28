import type { Progress, VersionStatus } from "./api";

export function StatusBadge({ status }: { status: VersionStatus }) {
  const label = { queued: "Queued", extracting: "Extracting…", extracted: "Extracted", failed: "Failed" }[status];
  return <span className={`badge status-${status}`}>{label}</span>;
}

export function ProgressSummary({ p }: { p: Progress }) {
  if (p.total === 0) return <span className="muted">—</span>;
  return (
    <span className="progress">
      {p.pending > 0 ? <strong className="attn">{p.pending} need review</strong> : <span className="ok">All reviewed</span>}
      <span className="muted">
        {" · "}
        {p.approved} approved · {p.corrected} corrected · {p.carried_over} carried over
        {p.gaps > 0 && <> · {p.gaps} gaps</>}
      </span>
    </span>
  );
}
