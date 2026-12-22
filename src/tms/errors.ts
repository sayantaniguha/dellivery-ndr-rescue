/** Base class for every failure the TMS client reports. */
export class TmsError extends Error {
  override name = "TmsError";
}

/** The TMS answered with an error status (4xx/5xx) and, usually, `{error: {code, message}}`. */
export class TmsHttpError extends TmsError {
  override name = "TmsHttpError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly attempts: number,
  ) {
    super(`TMS ${status} ${code}: ${message}`);
  }

  /** 422 means "the TMS rejected the values" (bad date, slot, pincode): ask the customer again. */
  get isValidation(): boolean {
    return this.status === 422;
  }
}

/** No HTTP answer at all: timeout, DNS, connection reset. */
export class TmsNetworkError extends TmsError {
  override name = "TmsNetworkError";
  constructor(
    message: string,
    readonly attempts: number,
  ) {
    super(message);
  }
}

/** The TMS answered 2xx, but the body didn't match the expected shape. */
export class TmsResponseShapeError extends TmsError {
  override name = "TmsResponseShapeError";
}

/**
 * A write failed in a way that does NOT tell us whether it was applied: retries ran out on
 * 5xx/429/network errors. The TMS may have applied it and lost the response. The caller must
 * keep the same Idempotency-Key and retry later, or check the shipment, but never re-send
 * with a new key.
 */
export function isAmbiguousWriteFailure(err: unknown): boolean {
  if (err instanceof TmsNetworkError) return true;
  // A 2xx with an unreadable body most likely WAS applied: verify, don't assume it failed.
  if (err instanceof TmsResponseShapeError) return true;
  if (err instanceof TmsHttpError) return err.status >= 500 || err.status === 429;
  return false;
}
