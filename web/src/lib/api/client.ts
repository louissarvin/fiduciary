import { z } from 'zod'
import { config } from '@/config'

export class ApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message)
  }
}

const Envelope = z.object({
  success: z.boolean(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  data: z.unknown(),
})

/** GET a backend route and validate the `data` payload against `schema`. */
export async function apiGet<T>(
  path: string,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
): Promise<T> {
  let res: Response
  try {
    res = await fetch(new URL(path, config.apiUrl), {
      signal,
      headers: { ...config.apiHeaders, accept: 'application/json' },
    })
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    throw new ApiError(
      'The Fiduciary API is not reachable right now.',
      'NETWORK',
      0,
    )
  }
  const env = Envelope.safeParse(await res.json().catch(() => null))
  if (!env.success)
    throw new ApiError(
      'Unexpected response from the API.',
      'BAD_RESPONSE',
      res.status,
    )
  if (!env.data.success) {
    const { code, message } = env.data.error ?? {
      code: 'ERROR',
      message: 'Request failed',
    }
    throw new ApiError(message, code, res.status)
  }
  const data = schema.safeParse(env.data.data)
  if (!data.success)
    throw new ApiError(
      'The API returned data in an unexpected shape.',
      'BAD_SHAPE',
      res.status,
    )
  return data.data
}

/** GET an unenveloped JSON document (.well-known files) and validate it. */
export async function apiGetRaw<T>(
  path: string,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
): Promise<T> {
  let res: Response
  try {
    res = await fetch(new URL(path, config.apiUrl), {
      signal,
      headers: { ...config.apiHeaders, accept: 'application/json' },
    })
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    throw new ApiError(
      'The Fiduciary API is not reachable right now.',
      'NETWORK',
      0,
    )
  }
  const data = schema.safeParse(await res.json().catch(() => null))
  if (!res.ok || !data.success)
    throw new ApiError(
      'Unexpected response from the API.',
      'BAD_RESPONSE',
      res.status,
    )
  return data.data
}

export type Price = { usdc: string; hbarTinybar: string | null }

