import OpenAI from 'openai';
import { z } from 'zod';
import { env } from '../../config/main-config.ts';

const client = new OpenAI({ apiKey: env.GROQ_API_KEY, baseURL: 'https://api.groq.com/openai/v1', maxRetries: 0, timeout: 60_000 });

export type Judged<T> = {
  data: T;
  reasoning: string | null;
  model: string;
  usage: { prompt: number; completion: number; reasoning: number };
};

export class AiError extends Error {}

// Free tier is 8k tokens/min: keep inputs as summaries, and serialize calls so bursts do not 429.
let chain: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
};

/**
 * Strict structured output: Groq constrains decoding to the schema. Schemas must not use optional
 * keys (use `.nullable()`). Retries once on parse/validation failure and waits out 429s.
 */
export function judge<S extends z.ZodType>(opts: {
  name: string;
  schema: S;
  system: string;
  input: unknown;
  effort?: 'low' | 'medium' | 'high';
}): Promise<Judged<z.output<S>>> {
  const jsonSchema = z.toJSONSchema(opts.schema, { target: 'draft-7' }) as Record<string, unknown>;
  delete jsonSchema.$schema;
  return serial(async () => {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await call(opts, jsonSchema);
        const msg = r.choices[0]?.message as { content: string | null; reasoning?: string } | undefined;
        if (!msg?.content) throw new AiError(`empty response (${r.choices[0]?.finish_reason})`);
        const data = opts.schema.parse(JSON.parse(msg.content));
        return {
          data,
          reasoning: msg.reasoning ?? null,
          model: r.model,
          usage: {
            prompt: r.usage?.prompt_tokens ?? 0,
            completion: r.usage?.completion_tokens ?? 0,
            reasoning: (r.usage as { completion_tokens_details?: { reasoning_tokens?: number } })?.completion_tokens_details?.reasoning_tokens ?? 0,
          },
        };
      } catch (e) {
        lastErr = e;
      }
    }
    throw new AiError(`ai_${opts.name}_failed: ${(lastErr as Error)?.message ?? lastErr}`);
  });
}

async function call(opts: { name: string; system: string; input: unknown; effort?: string }, schema: Record<string, unknown>, rl = 0): Promise<OpenAI.Chat.Completions.ChatCompletion> {
  try {
    return await client.chat.completions.create({
      model: env.GROQ_MODEL,
      reasoning_effort: (opts.effort ?? 'medium') as 'low' | 'medium' | 'high',
      temperature: 0,
      messages: [
        { role: 'system', content: opts.system },
        { role: 'user', content: JSON.stringify(opts.input) },
      ],
      response_format: { type: 'json_schema', json_schema: { name: opts.name, strict: true, schema } },
    });
  } catch (e) {
    if (e instanceof OpenAI.APIError && e.status === 429 && rl < 4) {
      const wait = Number(e.headers?.get?.('retry-after') ?? 5);
      await Bun.sleep(Math.min(Math.max(wait, 1), 60) * 1000);
      return call(opts, schema, rl + 1);
    }
    throw e;
  }
}
