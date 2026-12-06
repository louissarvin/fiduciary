import { queryOptions } from '@tanstack/react-query'
import {  topicMessages } from './client'
import type {RawTopicMessage} from './client';

const MAX_BYTES = 8_192

export type Feed = 'LEDGER' | 'OPINIONS' | 'DOCKETS' | 'AUDIT_TRAIL'

export type HcsEntry = {
  seq: number
  /** Consensus timestamp, the key HashScan opens the message's transaction by. */
  ts: string
  at: string
  payer: string | null
  /** Short headline, always plain text. */
  title: string
  /** Up to four key facts, always plain text. */
  facts: ReadonlyArray<readonly [string, string]>
  /** Set when the message is not our JSON, so the UI shows a neutral placeholder. */
  opaque: boolean
}

const utf8 = new TextDecoder('utf-8', { fatal: true })

/** Base64 message to a plain object, or null for anything else (binary, arrays, oversized). */
export function parseMessage(b64: string): Record<string, unknown> | null {
  try {
    const bin = atob(b64)
    if (bin.length > MAX_BYTES) return null
    const v: unknown = JSON.parse(
      utf8.decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))),
    )
    return v !== null && typeof v === 'object' && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

const scalar = (v: unknown): string | null =>
  typeof v === 'string'
    ? v.slice(0, 120)
    : typeof v === 'number' || typeof v === 'boolean'
      ? String(v)
      : null

const PICK: Record<Feed, ReadonlyArray<string>> = {
  LEDGER: ['category', 'amount', 'asset', 'counterparty'],
  OPINIONS: ['account', 'source', 'auditId', 'opinion'],
  DOCKETS: ['caseId', 'note', 'claimant', 'reason'],
  AUDIT_TRAIL: ['actor', 'ref', 'chain'],
}

/** "2026-12-05T09:24:22.603Z" from "1796462662.828978104". */
export const consensusIso = (ts: string) => {
  const s = Number(ts.split('.')[0])
  return Number.isFinite(s) ? new Date(s * 1000).toISOString() : ts
}

export function toEntry(feed: Feed, m: RawTopicMessage): HcsEntry {
  const j = parseMessage(m.message)
  const base = {
    seq: m.sequence_number,
    ts: m.consensus_timestamp,
    at: consensusIso(m.consensus_timestamp),
    payer: m.payer_account_id ?? null,
  }
  if (!j)
    return {
      ...base,
      title: 'Message not in the Fiduciary format',
      facts: [],
      opaque: true,
    }
  const title =
    scalar(j.type) ??
    scalar(j.action) ??
    scalar(j.decision) ??
    scalar(j.opinion) ??
    scalar(j.schema) ??
    'Message'
  const facts = PICK[feed].flatMap((k) => {
    const v = scalar(j[k])
    return v === null ? [] : [[k, v] as const]
  })
  return { ...base, title, facts, opaque: false }
}

export const feedQuery = (feed: Feed, topicId: string | null | undefined) =>
  queryOptions({
    queryKey: ['hcs', feed, topicId],
    enabled: !!topicId,
    queryFn: async ({ signal }) =>
      (await topicMessages(topicId!, { limit: 25, order: 'desc' }, signal)).map(
        (m) => toEntry(feed, m),
      ),
    refetchInterval: 10_000,
  })
