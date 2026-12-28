import { describe, expect, test } from 'bun:test';
import { MARKET_DATA_FORMATTERS, formatStockPrices } from './formatters.js';

describe('historical price tables', () => {
  for (const tool of ['get_stock_prices', 'get_crypto_prices']) {
    test(`${tool} includes high and low between open and close`, () => {
      const table = MARKET_DATA_FORMATTERS[tool]([
        { time: '2024-07-15', open: 100, high: 108.25, low: 97.5, close: 101, volume: 12_000 },
      ]);

      expect(table).toContain('| Date | Open | High | Low | Close | Volume |');
      expect(table).toContain('| 2024-07-15 | $100.00 | $108.25 | $97.50 | $101.00 | 12.0K |');
    });
  }

  test('keeps missing prices distinct from zero in each row', () => {
    const table = formatStockPrices([
      { date: '2024-07-15', open: 1, high: null, low: 0, close: 2, volume: 35 },
      { date: '2024-07-16', open: 2, high: 3, close: 2, volume: 42 },
    ]);

    expect(table).toContain('| 2024-07-15 | $1.00 | — | $0.00 | $2.00 | 35 |');
    expect(table).toContain('| 2024-07-16 | $2.00 | $3.00 | — | $2.00 | 42 |');
  });
});
