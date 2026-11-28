/** Shared constants for job coordination (used by api + worker). */
export const QUEUE_NAME = "extraction";
export const MAX_ATTEMPTS = 3;
export const LEASE_MS = 60_000;
export const HEARTBEAT_MS = 20_000;
export const RECONCILE_INTERVAL_MS = 30_000;

/** BullMQ job id: one per (version, attempt), so duplicate enqueues collapse. */
export function jobIdFor(versionId: string, attempts: number): string {
  return `${versionId}-a${attempts}`;
}

export type VersionStatus = "queued" | "extracting" | "extracted" | "failed";
export const IN_FLIGHT: readonly VersionStatus[] = ["queued", "extracting"];
