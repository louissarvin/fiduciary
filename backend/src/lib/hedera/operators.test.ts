import { describe, expect, test } from 'bun:test';
import { AUDITOR, closeOperators, onBeforeClose } from './operators.ts';

describe('closeOperators', () => {
  test('waits for registered queues before closing the clients', async () => {
    const order: string[] = [];
    onBeforeClose(async () => {
      await Bun.sleep(20);
      order.push('flushed');
    });
    const realClose = AUDITOR.client.close.bind(AUDITOR.client);
    AUDITOR.client.close = () => {
      order.push('closed');
      realClose();
    };
    await closeOperators();
    expect(order).toEqual(['flushed', 'closed']);
  });
});
