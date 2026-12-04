import { prisma, Prisma } from '../../lib/prisma.ts';
import { decodeTopic, type TopicMessage } from '../../lib/hedera/mirror.ts';
import { scanTopic, type ScanPage } from '../../lib/hedera/scan.ts';
import { createFold, decodeFold, encodeFold, type LedgerFold } from './fold.ts';

// Bump when fold semantics change: stored states are then refolded from genesis.
export const FOLD_VERSION = 1;
const GENESIS_TS = '0.000000000';
// Only the agent's own split messages are carried across pages, so foreign chunks cannot crowd them out.
const MAX_PENDING_CHUNKS = 1_000;

export type SavedFold = { version: number; lastTs: string; state: unknown };
type FoldState = { fold: unknown; pending: TopicMessage[] };
export type FoldStore = {
  load(topicId: string, agent: string): Promise<SavedFold | null>;
  /** Compare-and-set on the loaded version and lastTs; false when another reader saved first. */
  save(topicId: string, agent: string, expected: Pick<SavedFold, 'version' | 'lastTs'> | null, next: SavedFold): Promise<boolean>;
};

export const dbFoldStore: FoldStore = {
  load: (topicId, agent) => prisma.ledgerFoldCursor.findUnique({ where: { topicId_agent: { topicId, agent } }, select: { version: true, lastTs: true, state: true } }),
  save: async (topicId, agent, expected, next) => {
    const data = { ...next, state: next.state as Prisma.InputJsonValue };
    if (!expected) return (await prisma.ledgerFoldCursor.createMany({ data: [{ topicId, agent, ...data }], skipDuplicates: true })).count === 1;
    return (await prisma.ledgerFoldCursor.updateMany({ where: { topicId, agent, ...expected }, data })).count === 1;
  },
};

export class LedgerBehindError extends Error {
  constructor(
    readonly topicId: string,
    readonly lastTs: string,
  ) {
    super(`ledger ${topicId} fold behind mirror head at ${lastTs}; not acting on a partial fold`);
  }
}

/**
 * Folds an agent's ledger topic forward from its persisted position, at most `maxPages` per call; fold state and
 * position are saved together. `caughtUp` is false while pages remain, and callers must not act on that fold.
 */
export async function foldTopic(
  topicId: string,
  agent: string,
  opts: { maxPages: number; store?: FoldStore; fetch?: (path: string) => Promise<ScanPage | null> },
): Promise<{ fold: LedgerFold; caughtUp: boolean; pages: number; lastTs: string }> {
  const store = opts.store ?? dbFoldStore;
  const saved = await store.load(topicId, agent);
  const resume = saved?.version === FOLD_VERSION ? (saved.state as FoldState) : null;
  const fold = createFold(agent, resume ? decodeFold(resume.fold) : undefined);
  let pending = resume?.pending ?? [];
  let expected = saved && { version: saved.version, lastTs: saved.lastTs };
  let owner = true;
  const r = await scanTopic(topicId, {
    maxPages: opts.maxPages,
    initialTs: async () => GENESIS_TS,
    fetch: opts.fetch,
    store: {
      load: async () => (resume ? saved!.lastTs : null),
      save: async (_topic, lastTs) => {
        // Lost the race: the other reader's save covers the same messages, so keep folding in memory only.
        if (!owner) return;
        const state: FoldState = { fold: encodeFold(fold.snapshot()), pending };
        owner = await store.save(topicId, agent, expected, { version: FOLD_VERSION, lastTs, state });
        if (owner) expected = { version: FOLD_VERSION, lastTs };
      },
    },
    onPage: async (msgs) => {
      const d = decodeTopic([...pending, ...msgs]);
      fold.apply(d.messages);
      pending = d.pending.filter((m) => m.payer_account_id === agent).slice(-MAX_PENDING_CHUNKS);
    },
  });
  return { fold: fold.result(), caughtUp: r.caughtUp, pages: r.pages, lastTs: r.lastTs };
}
