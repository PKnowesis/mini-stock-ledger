// An error that maps directly to an HTTP response. Throwing one inside a transaction
// also rolls the transaction back, so nothing half-written survives.
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}
