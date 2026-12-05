import { mock } from 'bun:test';
import type { Adjudication } from '../src/modules/chapter/rulings.ts';
import type { DecisionOutcome } from '../src/modules/chapter/decision.ts';
import type { RulingDraft, DecisionDraft } from '../src/modules/chapter/guardrails.ts';
import { CLAIMS, DEBTOR, DECISIONS, ESTATE, FOLD, MIRROR_TXS, OWNER, estateAccount, relatednessOf, type ClaimCase, type DecisionCase } from './cases.ts';

// Runs the real adjudicate() and decide() (real prompts, real Groq, real guardrails) with the mirror,
// relatedness, price, endpoint probe and DB replaced by fixtures. Nothing touches the network except Groq.

type World = { decision: DecisionCase | null };
const world: World = { decision: null };

/** Any DB call the fixtures do not cover throws, so an eval can never write. */
function fakePrisma(trusteeId: string) {
  const d = () => {
    if (!world.decision) throw new Error('no decision case loaded');
    return world.decision;
  };
  const models: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> = {
    enrollment: { findUnique: async () => ({ ownerAccount: OWNER }) },
    audit: {
      findFirst: async () => {
        const c = d();
        const payers = c.audit.payers.map((p) => (p === 'TRUSTEE_TEST_BUY' ? { account: trusteeId, class: 'ARMS_LENGTH', usdMicro: '5000000', payments: 1 } : p));
        return { opinion: c.audit.opinion, figures: c.audit.figures, patterns: { payers }, endpointUrl: 'https://desk.example/haiku', testBuy: c.audit.testBuy };
      },
    },
    claim: {
      findMany: async () => [
        { cls: 'CUSTOMER', allowedAtomic: '90000000', asset: 'HBAR' },
        { cls: 'SUPPLIER', allowedAtomic: '1600000000', asset: 'HBAR' },
      ],
    },
  };
  return new Proxy(
    {},
    {
      get(_t, model: string) {
        const m = models[model];
        return new Proxy(
          {},
          {
            get(_u, op: string) {
              const f = m?.[op];
              if (!f) throw new Error(`eval harness: prisma.${model}.${op} is not allowed`);
              return f;
            },
          },
        );
      },
    },
  );
}

export type Judge = (opts: { name: string; schema: unknown; system: string; input: unknown }) => Promise<{ data: RulingDraft | DecisionDraft; reasoning: string | null; model: string; usage: { prompt: number; completion: number; reasoning: number } }>;

/** Installs the fixture mocks; with `offlineJudge`, Groq is replaced too (plumbing check). */
export async function installHarness(offlineJudge?: Judge) {
  const cfg = await import('../src/config/main-config.ts');
  const ops = await import('../src/lib/hedera/operators.ts');
  const policy = await import('../src/modules/chapter/policy.ts');
  const realMirror = await import('../src/lib/hedera/mirror.ts');
  const realRel = await import('../src/modules/audit/relatedness.ts');
  const realPricing = await import('../src/lib/pricing.ts');
  const realTestBuy = await import('../src/modules/audit/testBuy.ts');
  const realPrisma = await import('../src/lib/prisma.ts');

  mock.module('../src/lib/hedera/mirror.ts', () => ({
    ...realMirror,
    getTransaction: async (id: string) => (MIRROR_TXS[id] ? [MIRROR_TXS[id]] : []),
    getAccount: async (id: string) => (id === ESTATE && world.decision ? estateAccount(world.decision, policy.ESTATE_INITIAL_TINYBAR, cfg.USDC_TOKEN_ID) : null),
  }));
  mock.module('../src/modules/audit/relatedness.ts', () => ({ ...realRel, payerRelatedness: async (_agent: string, payer: string) => relatednessOf(payer) }));
  mock.module('../src/lib/pricing.ts', () => ({
    ...realPricing,
    hbarUsdMicro: async () => ({ microUsdPerHbar: world.decision?.microUsdPerHbar ?? 250_000n, source: 'chainlink' as const }),
  }));
  mock.module('../src/modules/audit/testBuy.ts', () => ({
    ...realTestBuy,
    guardedFetch: () => async () => new Response(null, { status: world.decision?.probeStatus ?? 503 }),
  }));
  mock.module('../src/lib/prisma.ts', () => ({ ...realPrisma, prisma: fakePrisma(ops.TRUSTEE.id) }));
  if (offlineJudge) {
    const realGroq = await import('../src/lib/ai/groq.ts');
    mock.module('../src/lib/ai/groq.ts', () => ({ ...realGroq, judge: offlineJudge }));
  }

  const { adjudicate } = await import('../src/modules/chapter/rulings.ts');
  const { decide } = await import('../src/modules/chapter/decision.ts');

  return {
    model: cfg.env.GROQ_MODEL,
    closeOperators: ops.closeOperators,
    ruleClaim: (c: ClaimCase): Promise<Adjudication> =>
      adjudicate({
        claim: { id: c.id, claimant: c.claim.claimant, amountAtomic: c.claim.amountAtomic, asset: 'HBAR', source: c.claim.source, note: c.claim.note, evidenceTxIds: c.claim.evidenceTxIds },
        agent: DEBTOR,
        fold: FOLD,
        alreadyAllowed: { CUSTOMER: 0n, SUPPLIER: 0n, SUBORDINATED: 0n },
      }),
    decideCase: async (c: DecisionCase): Promise<DecisionOutcome> => {
      world.decision = c;
      try {
        return await decide({ id: c.id, account: DEBTOR, estateAccount: ESTATE, enrollmentId: 'eval-enrollment' }, FOLD);
      } finally {
        world.decision = null;
      }
    },
  };
}

/** Echoes the expected answer, so a pass proves the fixtures and plumbing agree with the guardrails. */
export const expectedJudge: Judge = async (opts) => {
  const input = opts.input as { claim?: { id: string }; valuation?: { ruleChapter: '7' | '11'; liquidationValueUsd: string; goingConcernValueUsd: string } };
  const usage = { prompt: 0, completion: 0, reasoning: 0 };
  if (opts.name === 'ruling') {
    const c = CLAIMS.find((x) => x.id === input.claim?.id)!;
    const data: RulingDraft = { claimId: c.id, verdict: c.expected.verdict, allowedAtomic: c.expected.allowedAtomic, cls: c.expected.cls ?? 'SUPPLIER', reasons: ['offline'], citedTxIds: c.proofTxIds };
    return { data, reasoning: null, model: 'offline', usage };
  }
  const v = input.valuation!;
  const d = DECISIONS.find((x) => x.expected.goingConcernValueUsd === v.goingConcernValueUsd && x.expected.liquidationValueUsd === v.liquidationValueUsd)!;
  const data: DecisionDraft = {
    chapter: v.ruleChapter,
    liquidationValueUsd: v.liquidationValueUsd,
    goingConcernValueUsd: v.goingConcernValueUsd,
    auctionFloorUsd: d.expected.chapter === '11' ? v.goingConcernValueUsd : '0',
    supply: '100',
    rationale: ['offline'],
  };
  return { data, reasoning: null, model: 'offline', usage };
};
