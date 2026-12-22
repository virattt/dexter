import { describe, expect, test } from 'bun:test';
import { formatCashFlowStatements } from './formatters.js';

describe('cash flow statement amounts', () => {
  const render = (row: Record<string, unknown>) =>
    formatCashFlowStatements([{ fiscal_period: '2026-Q3', ...row }], { ticker: 'EXAMPLE' })
      .split('\n').at(-1);

  test('does not turn missing CapEx into zero or derive FCF without it', () => {
    expect(render({
      operating_cash_flow: 12_300_000_000,
      capital_expenditure: null,
      property_plant_and_equipment: null,
      free_cash_flow: null,
    })).toBe('| 2026-Q3 | 12.3B | — | — |');
  });

  test('does not derive negative FCF from missing operating cash flow', () => {
    expect(render({ capital_expenditure: -80 })).toBe('| 2026-Q3 | — | 80 | — |');
  });

  test('keeps reported FCF even when CapEx is unavailable', () => {
    expect(render({ operating_cash_flow: 150, free_cash_flow: 95 }))
      .toBe('| 2026-Q3 | 150 | — | 95 |');
  });

  test('keeps actual zeroes and gives reported FCF priority', () => {
    expect(render({ operating_cash_flow: 120, capital_expenditure: 0, free_cash_flow: 0 }))
      .toBe('| 2026-Q3 | 120 | 0 | 0 |');
    expect(render({ operating_cash_flow: 0, capital_expenditure: 0 }))
      .toBe('| 2026-Q3 | 0 | 0 | 0 |');
  });

  test('uses numeric fallback fields when the primary amounts are blank', () => {
    expect(render({
      operating_cash_flow: ' ',
      net_cash_flow_from_operations: '120',
      capital_expenditure: '',
      property_plant_and_equipment: '-25',
      free_cash_flow: ' ',
    })).toBe('| 2026-Q3 | 120 | 25 | 95 |');
    expect(render({
      operating_cash_flow: 0,
      net_cash_flow_from_operations: 120,
      capital_expenditure: 0,
      property_plant_and_equipment: -25,
    })).toBe('| 2026-Q3 | 0 | 0 | 0 |');
  });

  test('supports alternate amounts and derives FCF from complete data', () => {
    expect(render({ net_cash_flow_from_operations: '120', property_plant_and_equipment: '-40' }))
      .toBe('| 2026-Q3 | 120 | 40 | 80 |');
    expect(render({ operating_cash_flow: 120, capital_expenditure: -25, property_plant_and_equipment: -40 }))
      .toBe('| 2026-Q3 | 120 | 25 | 95 |');
  });
});
