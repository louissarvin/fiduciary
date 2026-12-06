import type { z } from 'zod'

export const inputClass = {
  inputWrapper:
    'rounded-[14px] border border-control bg-ink data-[hover=true]:bg-ink',
  label: 'label pb-2',
}

/** First message per top-level field from a zod error. */
export function fieldErrors(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {}
  for (const i of error.issues) out[String(i.path[0])] ??= i.message
  return out
}
