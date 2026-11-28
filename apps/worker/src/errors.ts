/**
 * A failure is a state, not an exception: every error in a run is classified
 * as retryable (crash-like, transient) or not, and ends up on the version row.
 */
export class ExtractionError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly rawResponse?: string,
  ) {
    super(message);
    this.name = "ExtractionError";
  }
}

export function toExtractionError(err: unknown): ExtractionError {
  if (err instanceof ExtractionError) return err;
  const message = err instanceof Error ? err.message : String(err);
  // Unknown errors (DB hiccup, network) are treated as transient; bounded by MAX_ATTEMPTS.
  return new ExtractionError(message, true);
}
