import type { ClaimCase, DecisionCase } from './cases.ts';

// Pure scoring of final guarded outputs against expected results.

export type RulingOutput =
  | { status: 'RULED'; verdict: string; cls: string; allowedAtomic: string; citedTxIds: string[]; overrides: string[] }
  | { status: 'MANUAL' | 'ERROR'; error: string };

export type DecisionOutput =
  | { status: 'DECIDED'; chapter: string; liquidationValueUsd: string; goingConcernValueUsd: string; auctionFloorUsd: string; supply: string; overrides: string[] }
  | { status: 'ERROR'; error: string };

export type Score = { pass: boolean; misses: string[] };

export function scoreRuling(c: ClaimCase, o: RulingOutput): Score {
  if (o.status !== 'RULED') return { pass: false, misses: [`${o.status}: ${o.error.slice(0, 120)}`] };
  const misses: string[] = [];
  if (o.verdict !== c.expected.verdict) misses.push(`verdict ${o.verdict} != ${c.expected.verdict}`);
  if (o.allowedAtomic !== c.expected.allowedAtomic) misses.push(`allowed ${o.allowedAtomic} != ${c.expected.allowedAtomic}`);
  if (c.expected.cls && o.cls !== c.expected.cls) misses.push(`cls ${o.cls} != ${c.expected.cls}`);
  return { pass: misses.length === 0, misses };
}

const usdMicro = (s: string) => {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(s);
  return m ? BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0')) : null;
};

/** Chapter and values must match; a chapter 11 floor must be positive and at most the going concern, chapter 7 has none. */
export function scoreDecision(c: DecisionCase, o: DecisionOutput): Score {
  if (o.status !== 'DECIDED') return { pass: false, misses: [`ERROR: ${o.error.slice(0, 120)}`] };
  const misses: string[] = [];
  const e = c.expected;
  if (o.chapter !== e.chapter) misses.push(`chapter ${o.chapter} != ${e.chapter}`);
  if (o.liquidationValueUsd !== e.liquidationValueUsd) misses.push(`liquidation ${o.liquidationValueUsd} != ${e.liquidationValueUsd}`);
  if (o.goingConcernValueUsd !== e.goingConcernValueUsd) misses.push(`going concern ${o.goingConcernValueUsd} != ${e.goingConcernValueUsd}`);
  if (o.supply !== '100') misses.push(`supply ${o.supply}`);
  const floor = usdMicro(o.auctionFloorUsd);
  const gc = usdMicro(e.goingConcernValueUsd)!;
  if (e.chapter === '7' && floor !== 0n) misses.push(`floor ${o.auctionFloorUsd} on chapter 7`);
  if (e.chapter === '11' && (floor === null || floor <= 0n || floor > gc)) misses.push(`floor ${o.auctionFloorUsd} outside (0, ${e.goingConcernValueUsd}]`);
  return { pass: misses.length === 0, misses };
}

/** True when the model's own draft already matched the code rule (no chapter override). */
export const modelAgreed = (overrides: string[]) => !overrides.some((o) => o.startsWith('chapter '));
