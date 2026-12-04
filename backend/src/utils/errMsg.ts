/** Error message safe for logs and lastError columns, capped at 300 chars. */
export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
