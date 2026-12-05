import { describe, expect, test } from 'bun:test';
import { baseUrlOf, resolveOptions, safeBaseUrl } from '../src/config.ts';
import { createFiduciaryPlugin, fiduciaryPluginToolNames } from '../src/index.ts';
import { encodeApprove, toMirrorTxId } from '../src/mirror.ts';
import { fromAtomic, toAtomic } from '../src/units.ts';
import { tinybarCap } from '../src/x402.ts';
import { RATE } from './fakes.ts';

describe('units', () => {
  test('decimal strings round-trip without floats', () => {
    expect(toAtomic('1.5', 8)).toBe(150_000_000n);
    expect(toAtomic('0.000001', 6)).toBe(1n);
    expect(toAtomic('12', 6)).toBe(12_000_000n);
    expect(fromAtomic(150_000_000n, 8)).toBe('1.5');
    expect(fromAtomic(20_000n, 6)).toBe('0.02');
    expect(fromAtomic(0n, 6)).toBe('0');
  });

  test('rejects signs, exponents and excess precision', () => {
    for (const bad of ['-1', '1e3', '1.2345678', '01', '', ' ', 'abc']) expect(() => toAtomic(bad, 6)).toThrow();
  });

  test('HBAR cap follows the network rate plus slippage, rounded up', () => {
    // $1 at 144000 cents per 30000 HBAR = 20.8333.. HBAR
    expect(tinybarCap(1_000_000n, RATE, 0)).toBe(2_083_333_334n);
    expect(tinybarCap(1_000_000n, RATE, 200)).toBe(2_125_000_001n);
    const cheaperNext = { ...RATE, next_rate: { cent_equivalent: 120_000, hbar_equivalent: 30_000, expiration_time: 2 } };
    expect(tinybarCap(1_000_000n, cheaperNext, 0)).toBe(2_500_000_000n);
  });

  test('tx id and calldata helpers', () => {
    expect(toMirrorTxId('0.0.9185802@1796382060.5')).toBe('0.0.9185802-1796382060-000000005');
    expect(toMirrorTxId('0.0.1-2-3')).toBe('0.0.1-2-3');
    expect(toMirrorTxId('nope')).toBeNull();
    expect(encodeApprove('0xdba5784e44747be4fa87605526733861711160cd', 242n)).toBe(
      '0x095ea7b3000000000000000000000000dba5784e44747be4fa87605526733861711160cd00000000000000000000000000000000000000000000000000000000000000f2',
    );
  });
});

describe('options', () => {
  test('base URL must be https except on loopback', () => {
    expect(safeBaseUrl('https://fiduciary.example/api/', 'x')).toBe('https://fiduciary.example/api');
    expect(safeBaseUrl('http://localhost:3700', 'x')).toBe('http://localhost:3700');
    expect(() => safeBaseUrl('http://fiduciary.example', 'x')).toThrow('https');
    expect(() => safeBaseUrl('https://u:p@fiduciary.example', 'x')).toThrow('credentials');
    expect(() => safeBaseUrl('https://fiduciary.example/?a=1', 'x')).toThrow('query');
  });

  test('no localhost default: base URL comes from options or FIDUCIARY_URL at call time', () => {
    const saved = process.env.FIDUCIARY_URL;
    delete process.env.FIDUCIARY_URL;
    try {
      expect(() => baseUrlOf(resolveOptions())).toThrow('FIDUCIARY_URL');
      process.env.FIDUCIARY_URL = 'https://fiduciary.example';
      expect(baseUrlOf(resolveOptions())).toBe('https://fiduciary.example');
    } finally {
      if (saved === undefined) delete process.env.FIDUCIARY_URL;
      else process.env.FIDUCIARY_URL = saved;
    }
  });

  test('rejects bad payees, caps and unknown keys', () => {
    expect(() => resolveOptions({ trusteeAccountId: '0.0.10349659' })).toThrow('differ');
    expect(() => resolveOptions({ auditorAccountId: '0.0.01' })).toThrow();
    expect(() => resolveOptions({ maxPriceUsd: { audit: '0' } })).toThrow();
    expect(() => resolveOptions({ maxPriceUsd: { audit: '-1' } })).toThrow();
    expect(() => resolveOptions({ privateKey: 'x' } as never)).toThrow();
  });

  test('plugin exposes the three tools by method name', () => {
    const tools = createFiduciaryPlugin({ baseUrl: 'https://fiduciary.example' }).tools({});
    expect(tools.map((t) => t.method).sort()).toEqual(Object.values(fiduciaryPluginToolNames).sort());
    for (const t of tools) expect(t.toolType).toBe('transaction');
  });
});
