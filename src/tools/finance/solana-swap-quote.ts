import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';

const tokens = {
  SOL: { mint: 'So11111111111111111111111111111111111111112', decimals: 9 },
  USDC: { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
};
const endpoint = 'https://www.bitpont.com/api/v1/agent/swap/solana/quote';
const slippageBps = 50;
const maxUnits = (1n << 64n) - 1n;
const units = z.string().refine(s => /^[1-9][0-9]{0,19}$/.test(s) && BigInt(s) <= maxUnits);
const status = z.object({
  stale: z.literal(false).optional(), partial: z.literal(false).optional(),
  degraded: z.literal(false).optional(), expired: z.literal(false).optional(),
  error: z.null().optional(), executable: z.literal(false).optional(),
});
const quote = status.extend({
  resource: z.literal('agent.solQuote'),
  state: z.literal('available'),
  freshness: z.enum(['fresh', 'unknown']),
  servedAt: z.int().positive(),
  data: status.extend({
    inputMint: z.string(), outputMint: z.string(), amount: units,
    slippageBps: z.literal(slippageBps), submitted: z.literal(false),
    feeReady: z.literal(true), outAmount: units, minOut: units,
    expiresAt: z.int().positive().optional(),
    fee: z.object({
      mint: z.string(), side: z.enum(['input', 'output']), amount: units,
      bps: z.literal(40), feeBps: z.literal(40), amountSource: z.literal('provider'),
    }),
  }),
});

// Keep token quantities out of floating point, including when rendering the result.
function display(value: string, symbol: keyof typeof tokens): string {
  const places = tokens[symbol].decimals;
  const digits = value.padStart(places + 1, '0');
  const fraction = digits.slice(-places).replace(/0+$/, '');
  return digits.slice(0, -places) + (fraction ? '.' + fraction : '') + ' ' + symbol;
}

export const solanaSwapQuote = new DynamicStructuredTool({
  name: 'get_solana_swap_quote',
  description: 'For explicit SOL to USDC or USDC to SOL swap estimates on Solana, send the exact sell amount to Bitpont. Report the timestamp, minimum and fee. Quotes change and require a fresh review. Never executes a trade.',
  schema: z.object({
    sell: z.enum(['SOL', 'USDC']),
    amount: z.string().describe('Positive decimal string in whole token units, e.g. "0.025" SOL.'),
  }),
  func: async ({ sell, amount }) => {
    const buy = sell === 'SOL' ? 'USDC' : 'SOL';
    const { decimals, mint: inputMint } = tokens[sell];
    const outputMint = tokens[buy].mint;
    const invalid = () => formatToolResult({ error: 'Enter a positive ' + sell + ' amount with up to ' + decimals + ' decimal places within the token range.' });
    if (!/^[0-9]{1,20}(?:\.[0-9]{1,9})?$/.test(amount)) return invalid();
    const [whole, fraction = ''] = amount.split('.');
    if (fraction.length > decimals) return invalid();
    const input = BigInt(whole + fraction.padEnd(decimals, '0'));
    if (input === 0n || input > maxUnits) return invalid();

    const unavailable = () => formatToolResult({ error: 'No verified Bitpont swap estimate available.' });
    try {
      const response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inputMint, outputMint, amount: input.toString(), slippageBps }),
      });
      if (response.status !== 200) return unavailable();
      const { servedAt, data } = quote.parse(await response.json());
      const now = Date.now();
      const feeToken = data.fee.side === 'input' ? sell : buy;
      const output = BigInt(data.outAmount);
      const minimum = BigInt(data.minOut);
      // The provider can round a fee on net output by one smallest unit.
      const expectedFee = data.fee.side === 'input' ? input * 40n / 10_000n : output * 40n / 9_960n;
      const reportedFee = BigInt(data.fee.amount);
      if (data.fee.side === 'input' && reportedFee >= input) return unavailable();
      const difference = reportedFee - expectedFee;
      if (difference < -1n || difference > 1n) return unavailable();
      // Discard old quotes even when the provider omits an explicit expiry.
      if (Math.abs(now - servedAt) >= 20_000 || (data.expiresAt !== undefined && data.expiresAt <= Math.max(now, servedAt))
        || data.inputMint !== inputMint || data.outputMint !== outputMint || data.amount !== input.toString()
        || data.fee.mint !== tokens[feeToken].mint || minimum > output
        || minimum < output * BigInt(10_000 - slippageBps) / 10_000n) return unavailable();

      return formatToolResult({
        kind: 'Indicative Solana swap estimate only. Requote before trading. Network fees may apply.',
        asOf: new Date(servedAt).toISOString(),
        sell: display(data.amount, sell), estimatedReceive: display(data.outAmount, buy),
        minimumReceive: display(data.minOut, buy), slippageBps,
        fee: display(data.fee.amount, feeToken), feeBps: data.fee.bps,
      }, ['https://www.bitpont.com/swap/' + sell.toLowerCase() + '/' + buy.toLowerCase() + '/']);
    } catch {
      return unavailable();
    }
  },
});
