import { describe, expect, test } from 'bun:test';
import { formatBalanceSheets, formatKeyRatios } from './formatters.js';

describe('inputs the DCF skill needs', () => {
  test('balance sheets keep debt, short-term investments and share count', () => {
    const table = formatBalanceSheets(
      [
        {
          fiscal_period: 'FY2025',
          total_assets: 500e9,
          total_liabilities: 300e9,
          shareholders_equity: 200e9,
          cash_and_equivalents: 30e9,
          current_investments: 20e9,
          total_debt: 90e9,
          outstanding_shares: 1_234_000_000,
        },
      ],
      { ticker: 'test' },
    );

    expect(table).toContain('| Cash | ST Investments | Total Debt | Shares Out |');
    expect(table).toContain('| FY2025 | 500.0B | 300.0B | 200.0B | 30.0B | 20.0B | 90.0B | 1.23B |');
  });

  test('missing balance sheet inputs are shown as missing, not zero', () => {
    const table = formatBalanceSheets([{ fiscal_period: 'FY2025', cash_and_equivalents: 1e9, total_debt: null }]);

    expect(table).toContain('| 1.0B | — | — | — |');
  });

  test('key metrics keep enterprise value and free cash flow figures', () => {
    const metrics = formatKeyRatios({
      ticker: 'test',
      market_cap: 1e12,
      enterprise_value: 1.04e12,
      free_cash_flow_growth: 0.123,
      free_cash_flow_per_share: 7.5,
    });

    expect(metrics).toContain('EV: 1.0T');
    expect(metrics).toContain('FCF Growth: 12.3% | FCF/Share: $7.50');
  });
});
